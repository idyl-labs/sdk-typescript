// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

// The page's side of Computer connections. It owns the access credential's
// requests (the client certificate, the Zone's session trust, session
// creates and renewals) and the session frames; its Worker owns the client
// certificate's key and every TLS connection. A session is opened by
// sending its create and its stream at the same time, named by one request
// ID, so nothing waits for the create unless the Computer's place or
// Activation is not yet known. The create answers with the place once the
// session is bound to the Activation that will serve it, while the session
// may still be pending, so the connection's handshake overlaps the end of
// the Computer's wake. The platform holds a session pending and unbound
// while the Computer's previous Activation is released, as just after the
// Computer went to sleep; only such an answer is read again, until the
// session is bound. A session created while its Computer is put to sleep
// is bound to the Computer's next Activation: a stream sent on the open
// connection that has no frame of the endpoint when the create answers a
// later Activation than the connection's, or that ended before its first
// frame, is sent once more, at the answered endpoint.

import {
  COMPUTER_SESSION_LEASE_MS,
  isComputerSessionPhaseTerminal,
  isZeroInstant,
  validateComputerSessionReason,
  validateCreateComputerSessionRequest,
  type ComputerSession as ServedSession,
  type ComputerSessionClient,
  type CreateComputerSessionRequest,
} from "../api/computer-session.js";
import { validateWorkloadSessionTerminalProfile } from "../api/workload-session.js";
import { ApiError, TransportError } from "../errors.js";
import {
  abortReason,
  abortable,
  asError,
  delay,
  managedSignal,
} from "../internal/abort.js";
import {
  isComputerSessionId,
  type ComputerSessionId,
} from "../resource/uuid-id.js";
import { present } from "../resource/validation.js";
import { pollUntil, sessionPlacementPauses, type WaitEvents } from "../wait.js";
import type { ComputerWatch } from "../api/computer-watch.js";
import {
  Listening,
  OPEN_WAIT_MS,
  type ChangeListener,
  type ComputerChange,
  type EventService,
  type ListeningState,
} from "./listening.js";
import type { ComputerSessionEndpoint } from "../api/computer-session-endpoint.js";
import {
  FrameError,
  FrameReader,
  encodeFrame,
  stdinFrames,
  validateOpenedFor,
} from "./frames.js";
import { filesSession } from "./files.js";
import type { ComputerFilesSession, FilesSessionHandlers } from "./files.js";
import type {
  EndpointFrame,
  OpenFrame,
  SessionFeature,
  SessionMode,
  TerminalSize,
} from "./frames.js";
import type { PageToWorker, WorkerToPage } from "./messages.js";
import { SessionTrustError, verifySessionTrust } from "./trust.js";
import { defaultTrustFloor, type TrustFloor } from "./trust-floor.js";
import type { SessionTrust, SessionTrustResponse, TrustKey } from "./trust.js";

/**
 * The Worker a connector runs its connections through: a dedicated Worker
 * whose module called `serveComputerConnections`, or the `worker` that
 * `connectInThisThread` returns. The messages between them belong to the
 * connection and are opaque to the caller.
 */
export interface WorkerPort {
  /**
   * Sends a message to the Worker, as `Worker.postMessage` does.
   *
   * @param message a request of the connection's own protocol
   * @param transfer the buffers whose ownership passes to the Worker
   */
  postMessage(message: PageToWorker, transfer?: Transferable[]): void;
  /**
   * Calls `listener` with each message the Worker sends, as
   * `Worker.addEventListener` does.
   *
   * @param type always `message`
   * @param listener called with each message, in the order the Worker sent
   *   them
   */
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<WorkerToPage>) => void,
  ): void;
}

/** The client certificate the platform issued for the Worker's key. */
export interface IssuedCertificate {
  /** DER, leaf first. */
  readonly chain: readonly Uint8Array[];
  /** The dock admission lease, exactly as issued. */
  readonly admissionLease: Uint8Array;
  readonly notAfterMs: number;
}

/**
 * A session trust response and the trust scope the client's own placement
 * names, which the bundle must name too: the client, not the bundle,
 * chooses the scope it is held to.
 */
export interface PlacedSessionTrust {
  readonly scope: string;
  readonly response: SessionTrustResponse;
}

/** The platform requests the connector makes, with the page's credential. */
export interface ConnectorApi {
  /** Issues a client certificate for a DER certificate request. */
  certify(
    request: Uint8Array,
    signal?: AbortSignal,
  ): Promise<IssuedCertificate>;
  /**
   * The session trust of the Zone that serves the Account, with that Zone
   * as the client's placement names it.
   */
  sessionTrust(signal?: AbortSignal): Promise<PlacedSessionTrust>;
  /**
   * Creates a session of a Computer. When the answer is lost, `wanted` says
   * whether anybody still waits for the session: only then is the create sent
   * once more.
   */
  createSession(
    computer: string,
    request: CreateComputerSessionRequest,
    wanted: () => boolean,
  ): Promise<ServedSession>;
  /**
   * Reads one session of a Computer as it now is. A response naming
   * another session is refused.
   */
  readSession(
    computer: string,
    session: string,
    signal: AbortSignal,
  ): Promise<ServedSession>;
  /**
   * Renews the named sessions of a Computer, each on its own renew route.
   * Calls `over` with each that renewing again cannot keep: the platform
   * does not know it or holds it as final. Rejects when one failed only for
   * now, such as on a network failure or a server error.
   */
  renewSessions(
    computer: string,
    sessions: readonly string[],
    over: (session: string) => void,
  ): Promise<void>;
  /** Cancels one session of a Computer; cancelling an ended one is a no-op. */
  cancelSession(computer: string, session: string): Promise<void>;
  /** Creates the Computer watch of the connector's Namespace. */
  createWatch(): Promise<ComputerWatch>;
}

/**
 * Where a Computer's sessions were last placed, kept across page loads so
 * the first session after a reload need not wait for its create. The value
 * is opaque to the caller and is never authority: a stale one costs one
 * fast refusal.
 */
export interface PlacementMemory {
  /**
   * The value `save` last kept for a Computer, or `undefined` when it kept
   * none.
   *
   * @param computer the Computer's ID
   */
  load(computer: string): string | undefined;
  /**
   * Keeps `value` for a Computer, in place of any value kept before.
   *
   * @param computer the Computer's ID
   * @param value the opaque value to keep, exactly as given
   */
  save(computer: string, value: string): void;
}

/** What a connector needs. */
export interface ComputerConnectorOptions {
  readonly worker: WorkerPort;
  /** The compiled Computer connection module. */
  readonly module: WebAssembly.Module;
  readonly network: string;
  /** The Network trust keys this client pins. */
  readonly trustKeys: readonly TrustKey[];
  /** The Account the page acts as, read once when the connector starts. */
  readonly account: () => Promise<string>;
  readonly api: ConnectorApi;
  readonly placements?: PlacementMemory;
  /** The kind of client every session create states; `sdk` when absent. */
  readonly client?: ComputerSessionClient;
  /** The edge's browser listener; derived from the Zone when absent. */
  readonly edgeUrl?: (zone: string) => string;
  /**
   * Where the highest accepted session trust version is kept per Network
   * and Zone; when absent, the page's IndexedDB floor, or its memory where
   * IndexedDB is absent or its `open` throws.
   */
  readonly trustFloor?: TrustFloor;
}

/** What one session stream runs. */
export interface SessionOpen {
  /**
   * What the stream runs: `shell`, an interactive shell on a terminal; or
   * `exec`, one command.
   */
  readonly mode: "shell" | "exec";
  /**
   * The shell a `shell` session runs, as a clean absolute path; when
   * absent, the Computer chooses.
   */
  readonly shell?: string;
  /**
   * An `exec` session's command and its arguments: 1 to 1024 arguments of
   * at most 32 KiB together, the first naming the program.
   */
  readonly command?: readonly string[];
  /**
   * Whether the session runs on a terminal. A `shell` session always does;
   * `false` when absent.
   */
  readonly tty?: boolean;
  /** The terminal's size; stated when, and only when, `tty` is `true`. */
  readonly size?: TerminalSize;
  /**
   * The terminal type, such as `xterm-256color`; stated when, and only
   * when, `tty` is `true`.
   */
  readonly term?: string;
  /** The terminal's locale, such as `C.UTF-8`; only a terminal session states one. */
  readonly locale?: string;
  /**
   * Holds the session until the Computer's machine has finished starting
   * its services, and starts its process only then: when the services the
   * machine starts at boot have each started or failed. A service that fails
   * does not hold up the wait. `false` or absent starts the session without
   * that wait, whatever the services are doing.
   *
   * The Computer's session agent, the program in the Computer that starts
   * its sessions, holds each session for at most 20 s. When the machine is
   * still not ready by then, the agent answers `machine_not_ready`, and
   * nothing has run. The open then cancels that session and at once opens
   * another, with the same open and a fresh request ID: the agent's hold
   * is the wait. No attempt starts more than 120 s after the first began,
   * and the open's `signal` bounds the whole wait. The open sets no time
   * limit of its own on the endpoint's answer. It opens again only after
   * `machine_not_ready`, and only when the agent held the attempt for at
   * least 1 s. When the wait stops, the open resolves with the last
   * attempt's stream, whose `output` carries that `machine_not_ready` error
   * frame. Any other answer ends the open as it ends an open that does not
   * wait, and so does a session create that IDYL refuses. An agent older
   * than the option rejects the open with
   * {@link ComputerWaitUntilReadyUnsupportedError}, and the open is never
   * sent again without the wait.
   */
  readonly waitUntilReady?: boolean;
  /**
   * Whether an `exec` session's `output` goes on after `exit` until the
   * Computer's changes are saved, and ends with a `saved` frame that says how
   * the save went. `false` ends the output at `exit`, and the changes are
   * saved in the same way. `true` when absent. Only an `exec` session states
   * this option.
   */
  readonly saveResult?: boolean;
}

/** What an open asks for beside its stream. */
export interface SessionOpenOptions {
  /**
   * Ends the open when it aborts before the open resolves: the open
   * rejects with the signal's reason, and a session that opens afterwards
   * is closed. It bounds the whole wait of an open with `waitUntilReady`:
   * no session is created after it aborts. `undefined` lets the open run
   * to its end.
   */
  readonly signal?: AbortSignal;
}

/** What any session stream the connector opens runs. */
type StreamOpen = Omit<SessionOpen, "mode"> & {
  readonly mode:
    | SessionOpen["mode"]
    | "files"
    | "system-console"
    | "desktop"
    | "desktop-view";
  /** A System Console's quiet start, stated on its create alone. */
  readonly quietBoot?: boolean;
};

/**
 * What a System Console's open asks for beside its stream.
 */
export interface ComputerSystemConsoleOptions {
  /**
   * Asks that a wake the session causes start the machine quietly, as a
   * wake for a terminal does, so the System Console shows little of a
   * healthy start before the login. `false` or absent shows the whole
   * start. It changes nothing on a Computer that is awake.
   */
  readonly quietBoot?: boolean;
}

/**
 * Which of an Activation's two endpoints a Computer connection reaches: its
 * session endpoint, inside the Computer, or its System Console endpoint, on
 * the host that runs the Computer.
 */
type ConnectionTarget = "endpoint" | "console";

/** The key of the connector's connection to `target` of `computer`. */
function connectionKey(computer: string, target: ConnectionTarget): string {
  return target === "endpoint" ? computer : `${computer} console`;
}

/** The most arguments an exec's command holds. */
const MAX_COMMAND_ARGS = 1024;
/** The most bytes an exec's command holds. */
const MAX_COMMAND_BYTES = 32 << 10;

/** The largest terminal dimension, in character cells. */
const MAX_TERMINAL_DIMENSION = 10_000;

/**
 * Judges an open's stream before its create or its stream is sent, as the
 * endpoint judges its open frame: a terminal states its size, 1 to 10000
 * cells each way, and a type and locale
 * `validateWorkloadSessionTerminalProfile` admits, and only a terminal
 * does; a shell runs on a terminal, names no command, and names its shell,
 * when it does, by a clean absolute path; and an exec names its command
 * alone, 1 to 1024 arguments of at most 32 KiB together, the first naming
 * its program. A `system-console`, a `desktop` and a `desktop-view` stream
 * name nothing else. An `ssh` stream is refused: it carries raw bytes after
 * `opened` and opens with OpenSSH. Only an exec or a shell takes
 * `waitUntilReady`, and only an exec `saveResult`. Throws a `TypeError`.
 */
export function validateSessionOpen(open: StreamOpen): void {
  const mode: string = open.mode;
  if (mode === "ssh") {
    throw new TypeError(
      "an ssh session carries raw bytes after opened and opens with OpenSSH",
    );
  }
  const wait: unknown = open.waitUntilReady;
  if (wait !== undefined) {
    if (typeof wait !== "boolean") {
      throw new TypeError("waitUntilReady must be a boolean");
    }
    if (wait && mode !== "exec" && mode !== "shell") {
      throw new TypeError("only an exec or a shell takes waitUntilReady");
    }
  }
  const saveResult: unknown = open.saveResult;
  if (saveResult !== undefined) {
    if (typeof saveResult !== "boolean") {
      throw new TypeError("saveResult must be a boolean");
    }
    if (mode !== "exec") throw new TypeError("only an exec takes saveResult");
  }
  const tty = open.tty ?? false;
  const command = open.command ?? [];
  const shell = open.shell ?? "";
  if (tty !== (open.size !== undefined)) {
    throw new TypeError(
      "a terminal session states its size, and only a terminal session does",
    );
  }
  if (open.size !== undefined) validateTerminalSize(open.size);
  if (
    tty !== ((open.term ?? "") !== "") ||
    (!tty && (open.locale ?? "") !== "")
  ) {
    throw new TypeError(
      "a terminal session names its terminal type, and only a terminal session names a terminal",
    );
  }
  if (tty) {
    validateWorkloadSessionTerminalProfile({
      type: open.term ?? "",
      ...(open.locale === undefined ? {} : { locale: open.locale }),
    });
  }
  switch (open.mode) {
    case "shell":
      if (!tty || command.length > 0) {
        throw new TypeError(
          "a shell session runs on a terminal and names no command",
        );
      }
      if (shell !== "" && !isCleanAbsolutePath(shell)) {
        throw new TypeError(
          `shell ${JSON.stringify(shell)} is not a clean absolute path`,
        );
      }
      break;
    case "exec":
      if (shell !== "") {
        throw new TypeError("an exec names its command alone");
      }
      validateCommand(command);
      break;
    case "files":
      if (tty || shell !== "" || command.length > 0) {
        throw new TypeError("a files stream names nothing else");
      }
      break;
    case "system-console":
      if (tty || shell !== "" || command.length > 0) {
        throw new TypeError("a system-console stream names nothing else");
      }
      break;
    case "desktop":
    case "desktop-view":
      if (tty || shell !== "" || command.length > 0) {
        throw new TypeError(`a ${mode} stream names nothing else`);
      }
      break;
    default:
      throw new TypeError("unsupported mode");
  }
}

const utf8 = new TextEncoder();

function validateTerminalSize(size: TerminalSize): void {
  const inBounds = (dimension: number): boolean =>
    Number.isSafeInteger(dimension) &&
    dimension >= 1 &&
    dimension <= MAX_TERMINAL_DIMENSION;
  if (!inBounds(size.cols) || !inBounds(size.rows)) {
    throw new TypeError(
      `terminal size ${String(size.cols)}x${String(size.rows)} is outside 1 to ${String(MAX_TERMINAL_DIMENSION)}`,
    );
  }
}

/**
 * Whether `path` is absolute, holds no NUL, and is already in its clean
 * form: no empty, `.` or `..` segment and no trailing slash, except the
 * root `/` itself.
 */
function isCleanAbsolutePath(path: string): boolean {
  if (!path.startsWith("/") || path.includes("\0")) return false;
  if (path === "/") return true;
  return path
    .slice(1)
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function validateCommand(command: readonly string[]): void {
  if (command.length === 0 || command.length > MAX_COMMAND_ARGS) {
    throw new TypeError(
      `an exec's command must hold 1 to ${String(MAX_COMMAND_ARGS)} arguments`,
    );
  }
  let total = 0;
  for (const argument of command) {
    total += utf8.encode(argument).length;
    if (argument.includes("\0")) {
      throw new TypeError("an exec's command holds a NUL");
    }
  }
  if (command[0] === "" || total > MAX_COMMAND_BYTES) {
    throw new TypeError(
      `an exec's command names its program and is at most ${String(MAX_COMMAND_BYTES)} bytes`,
    );
  }
}

/** Whether the session `open` opens ends with its save result, not its exit. */
function endsWithSave(open: StreamOpen): boolean {
  return open.mode === "exec" && open.saveResult !== false;
}

/**
 * The features an open asks for, by mode: a shell and an exec ask for a
 * session that survives the loss of its stream, and an exec also for its
 * save result after exit unless it wants none; a System Console, a desktop
 * and a view of one each ask for raw bytes after `opened`, the one feature
 * they take.
 * The endpoint refuses a feature its mode does not take: a shell takes no
 * save result, and a files stream takes no feature.
 */
function featuresFor(open: StreamOpen): readonly SessionFeature[] {
  switch (open.mode) {
    case "shell":
      return ["reattach"];
    case "exec":
      return endsWithSave(open) ? ["reattach", "save-result"] : ["reattach"];
    case "system-console":
    case "desktop":
    case "desktop-view":
      return ["raw-after-opened"];
    default:
      return [];
  }
}

/**
 * The features `open` asks for: its mode's, then `wait-until-ready` when
 * it waits for the Computer's machine to be ready.
 */
function openFeatures(open: StreamOpen): readonly SessionFeature[] {
  const features = featuresFor(open);
  return open.waitUntilReady === true
    ? [...features, "wait-until-ready"]
    : features;
}

/**
 * The longest an open with `waitUntilReady` keeps opening sessions while
 * the endpoint answers `machine_not_ready`, in milliseconds: no attempt
 * starts later than this after the first began. The endpoint holds one
 * session for at most 20 s, because IDYL ends a session that has not
 * started within its attach window, so a longer wait takes several
 * sessions. A machine whose boot is held up by one failing service
 * finishes booting within the limit its service manager sets for one
 * service, about 90 s.
 */
const WAIT_UNTIL_READY_BOUND_MS = 120_000;
/**
 * The shortest hold, in milliseconds, after which a `machine_not_ready`
 * answer is followed by another session. An endpoint that answers sooner
 * does not hold the session, and opening again would only loop.
 */
const WAIT_UNTIL_READY_MIN_HOLD_MS = 1_000;

/** The open frame of a stream that names `requestID` and runs `open`. */
function openFrame(requestID: string, open: StreamOpen): OpenFrame {
  return {
    requestID,
    mode: open.mode,
    tty: open.tty ?? false,
    features: openFeatures(open),
    ...present("shell", open.shell),
    ...present("command", open.command),
    ...present("size", open.size),
    ...present("term", open.term),
    ...present("locale", open.locale),
  };
}
const RENEW_EVERY_MS = 60_000;
/**
 * The bounds of the pause between attempts to reattach, in milliseconds:
 * the first, doubled after each attempt up to the longest; each pause is
 * drawn from the upper half of its bound, and raised to the pause the
 * platform asks for, at most {@link REATTACH_ASKED_MAX_MS}.
 */
const REATTACH_PAUSE_MS = 100;
const REATTACH_PAUSE_MAX_MS = 2_000;
const REATTACH_ASKED_MAX_MS = 30_000;
/**
 * The longest pause between attempts to reattach while the machine that runs
 * the Computer does not answer, in milliseconds. Every session on that machine
 * was lost at once and each attempt creates a grant, so it is longer than
 * {@link REATTACH_PAUSE_MAX_MS}. The minute the platform advises then is for a
 * new request: a session whose machine is back would wait it out.
 */
const REATTACH_AWAY_MAX_MS = 8_000;
/**
 * The bounds of the pause after a certificate request fails, in
 * milliseconds. The renewal of a certificate still in use starts from the
 * slow one. With none in use the first pause is seconds. Each doubles up to
 * the longest, but work that needs a certificate now never waits for more
 * than {@link NEEDED_PAUSE_MAX_MS} unless the platform asks for it.
 */
const FIRST_PAUSE_MS = 4_000;
const NEEDED_PAUSE_MAX_MS = 32_000;
const RENEW_PAUSE_MS = 2 * RENEW_EVERY_MS;
const RENEW_PAUSE_MAX_MS = 300_000;
/**
 * How long before its certificate ends an active dock is protected, and the
 * longest one request for a certificate and trust takes, so that a renewal
 * has answered by the end, in milliseconds.
 */
const LAST_MS = 30_000;
/** How often in a row the background asks for a certificate with none in use. */
const BACKGROUND_TRIES = 6;
/**
 * How long one reattach's grant is tried before another is created, in
 * milliseconds, so a Computer placed anew is found while an endpoint that
 * cannot be reached costs no create per attempt.
 */
const REATTACH_CREATE_EVERY_MS = 30_000;
const KEEPALIVE_MS = 20_000;
/**
 * The least time an open reads a session its create answered pending
 * without its endpoint before it gives up on the session being bound, and
 * the bound when no answer states the session's `readyBy`, in milliseconds.
 */
const BIND_WAIT_MS = 30_000;
/**
 * How long past a pending session's `readyBy` an open still reads it, in
 * milliseconds: the platform fails the session at `readyBy`, and the grace
 * covers its sweep and the clocks of this host and the platform
 * disagreeing, so the open normally reads the session failed.
 */
const READY_BY_GRACE_MS = 30_000;

/** A request to the Worker, before its `ref`. */
type Request = PageToWorker extends infer T
  ? T extends { readonly ref: number }
    ? Omit<T, "ref">
    : never
  : never;

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

/** What admits a dock. It outlives the dock until the certificate ends. */
interface Credentials {
  readonly certificate: IssuedCertificate;
  readonly trust: SessionTrust;
}

interface Docked extends Credentials {
  readonly dock: number;
  streams: number;
  /** Whether a successor was asked for, to keep its streams past the end. */
  protected?: boolean;
  idle?: boolean;
  /** The client service lane profile the dock's edge serves; empty for none. */
  readonly serviceLaneProfile: string;
}

interface Connection {
  /** The Worker's handle, replaced once if the first lane is draining. */
  handle: number;
  readonly dock: number;
  readonly node: string;
  readonly established: Promise<number>;
  readonly streams: Map<number, SessionStream>;
  readonly listener: (m: WorkerToPage) => void;
  /**
   * The Activation epoch the endpoint's certificate names, once the
   * connection is established; 0 before.
   */
  epoch: number;
  /** The connection ended or was closed: no stream opens on it. */
  closed: boolean;
}

/** A lane to a machine's data dock, as the connector keeps it. */
interface Lane {
  /** The Worker's handle for the lane. */
  readonly handle: number;
  /**
   * Drops the lane from the connector, without closing it, while it is still
   * the lane kept for its machine.
   */
  readonly forget: () => void;
}

/** One stream of a Computer connection, as a session uses it. */
interface StreamPath {
  /** Sends bytes on the stream. */
  readonly send: (bytes: Uint8Array) => void;
  /** Finishes the stream's write side. */
  readonly finish: () => void;
  /** Stops the stream's frames and end from reaching its session. */
  readonly detach: () => void;
}

/**
 * The most bytes of frames a session keeps, from its stream's open until
 * its create answers, to send again on the stream that replaces it.
 */
const MAX_RESEND_BYTES = 1 << 20;

/**
 * One page's end-to-end encrypted connections to the Account's Computers.
 * Each session's bytes are readable only by the page and the Computer.
 */
export interface ComputerConnector {
  /**
   * Starts the Worker, obtains the page's client certificate and the
   * Network's signed trust, and connects. Call it when the page loads
   * to prepare the connection ahead of a session. A session after an
   * idle period can reconnect. A call after a failure starts again.
   *
   * @throws {@link SessionTrustError} the Network's session trust fails
   *   verification or is older than the trust floor, or the floor cannot
   *   be read or written
   * @throws {@link ApiError} IDYL refuses the client certificate or the
   *   session trust
   * @throws {@link TransportError} a request to IDYL does not complete
   * @throws Error the connection between the client and IDYL ends while
   *   the connector connects
   */
  ready(): Promise<void>;
  /**
   * Gets ready to open sessions on a Computer at once, where it was last
   * placed. It sends nothing for a Computer whose place it does not know,
   * and a failure only leaves the next session to connect.
   *
   * @param computer the Computer's ID
   */
  prepare(computer: string): void;
  /**
   * Opens a session on the Computer `computer` (its ID). Resolves once its
   * stream is open; its output, exit and save result arrive on the
   * stream's `output`. An `opened` that does not answer the open's mode,
   * as one carrying an SSH host key does for any mode but `ssh`, errors the
   * output with a `FrameError`, finishes the stream, and stops the
   * session's renewals, leaving it to its lease. An `ssh` session's stream carries raw SSH bytes
   * after `opened`, not frames, so the connector never opens one: OpenSSH
   * does.
   *
   * A stream with no frame of the endpoint yet when the create answers
   * that the session's grant is installed on a later Activation of the
   * Computer than the connection's, as when the Computer was put to sleep
   * just before, is sent there once more, followed by the input written to
   * it so far, up to 1 MiB; a stream that ended before its first frame
   * waits for that answer. Both happen within the 30 s the open waits for
   * the endpoint's first frame. Since the grant is installed on that
   * Activation alone, and admits one stream, a command never runs twice. An open of mode `ssh` or `reattach` rejects with a `TypeError`
   * before anything is sent, so it neither wakes nor reaches the Computer,
   * and so do an open of mode `system-console`, which
   * {@link ComputerConnector.openSystemConsole} opens, one of mode
   * `desktop`, which {@link ComputerConnector.openDesktop} opens, and one of
   * mode `desktop-view`, which {@link ComputerConnector.viewDesktop} opens.
   *
   * A shell or exec refused with `not_granted` while its session is
   * pending without an endpoint may open one more stream, on the same
   * connection, once that session is ready. The wait and stream share
   * 20 seconds from the refusal. This never creates another session or
   * replays input. A stream already sent input returns the refusal.
   *
   * An open with `waitUntilReady` resolves only once the endpoint has
   * answered its stream, and has no 30 s limit on that answer: it waits
   * until the Computer's machine is ready, as
   * {@link SessionOpen.waitUntilReady} describes, within `options.signal`.
   *
   * If the stream ends before the final frame of a `shell` or `exec`
   * session, the connector reconnects and tries to reattach. It docks
   * again if the dock closed. Reattachment uses a separate grant for the
   * same session and never starts the command a second time. Output resumes
   * after the last byte delivered, as {@link SessionOutput} describes.
   * Renewals continue for up to three minutes after the loss, the length
   * of the session lease. If reattachment fails, `output` ends as it
   * would have on the original stream loss.
   *
   * A session without a terminal cannot reattach after its stream has
   * carried standard input. Some input may have failed to reach the
   * process, so the process ends by the time the lease expires.
   *
   * Calling `close`, cancelling `output` or aborting a running command's
   * signal tells the endpoint to end the session. If the client disappears
   * without ending the session, the session runs until its lease expires
   * and keeps the Computer awake for up to three minutes.
   *
   * @param computer the Computer's ID
   * @param open what the session runs
   * @param options what the open asks for beside its stream
   * @throws TypeError `open` is not one the endpoint takes; nothing is sent
   * @throws {@link ComputerWaitUntilReadyUnsupportedError} the open asked
   *   to wait until the Computer's machine is ready, and the Computer's
   *   session agent is older than that option; nothing ran
   * @throws {@link ComputerSessionEndedError} the session ended before it
   *   opened
   * @throws {@link ComputerEndpointUnavailableError} the Computer started
   *   but its endpoint never answered
   * @throws {@link ApiError} IDYL refuses the session, such as with
   *   `OUT_OF_USAGE`
   * @throws {@link TransportError} a request to IDYL does not complete
   * @throws {@link SessionTrustError} the connector cannot get ready, as
   *   {@link ComputerConnector.ready} rejects
   * @throws DOMException a `TimeoutError` when IDYL does not bind the
   *   session to the Computer by its ready-by time, or an `AbortError` when
   *   `close` is called first
   * @throws Error the connection to the Computer, or between the client and
   *   IDYL, ends before the stream opens, or `options.signal`'s reason when
   *   it aborts before the open resolves
   */
  open(
    computer: string,
    open: SessionOpen,
    options?: SessionOpenOptions,
  ): Promise<ComputerSessionStream>;
  /**
   * Opens a `files` session on the Computer `computer` (its ID): listings
   * of the folders it watches, from the Computer's live disk, delivered to
   * `handlers`. Resolves once its stream is open; it watches nothing until
   * the caller calls `watch`. A Computer that is not awake refuses the
   * session with a `ComputerNotAwakeError` and is neither woken nor kept
   * awake: the returned promise rejects with that error, or, when the stream
   * was opened before the refusal arrived, the session ends `failed` with the
   * same error.
   *
   * @param computer the Computer's ID
   * @throws {@link ComputerNotAwakeError} the Computer is not awake
   * @throws {@link ApiError} IDYL refuses the session for another reason
   * @throws {@link TransportError} a request to IDYL does not complete
   * @throws {@link SessionTrustError} the connector cannot get ready, as
   *   {@link ComputerConnector.ready} rejects
   * @throws Error the connection to the Computer, or between the client and
   *   IDYL, ends before the stream opens
   */
  openFiles(
    computer: string,
    handlers: FilesSessionHandlers,
  ): Promise<ComputerFilesSession>;
  /**
   * Opens the System Console of the Full VM Computer `computer` (its ID):
   * the machine's own console, with its boot messages and system output.
   * Resolves once the endpoint has answered the session's `opened` with its
   * replay length; from then on the session's `output` carries the
   * console's raw bytes and `write` types on the console. On a sleeping
   * Computer the session wakes it, with the whole start shown unless
   * `options.quietBoot` asks for a quiet one, and it keeps the Computer
   * awake as an open terminal does.
   *
   * The session rides a connection of its own, to the System Console
   * endpoint of the Computer's Activation, on the host that runs the
   * Computer, whose certificate must name the Computer and that Activation
   * with the console segment; a session endpoint's certificate is refused,
   * and a connection to the session endpoint never carries a System
   * Console. The session is never reattached, and the console takes no
   * resize: it is 80 columns by 24 rows. Its encryption ends on the host
   * that runs the Computer, not inside the Computer.
   *
   * @param computer the Computer's ID
   * @param options what the open asks for beside its stream
   * @throws {@link ApiError} IDYL refuses the session, with
   *   `ERROR_CODE_FULL_VM_REQUIRED` for a Computer that is not a Full VM
   * @throws {@link ComputerSessionEndedError} the session ended before it
   *   opened
   * @throws {@link ComputerEndpointUnavailableError} the Computer started
   *   but its System Console endpoint never answered
   * @throws {@link FrameError} the endpoint's first frame cannot be read, or
   *   its `opened` does not carry exactly the session and its replay length
   * @throws {@link TransportError} a request to IDYL does not complete
   * @throws {@link SessionTrustError} the connector cannot get ready, as
   *   {@link ComputerConnector.ready} rejects
   * @throws DOMException a `TimeoutError` when the endpoint does not answer
   *   in time, or an `AbortError` when `close` is called first
   * @throws Error the endpoint refuses the session, or the connection to
   *   the Computer, or between the client and IDYL, ends before the session
   *   opens
   */
  openSystemConsole(
    computer: string,
    options?: ComputerSystemConsoleOptions,
  ): Promise<ComputerSystemConsoleStream>;
  /**
   * Opens the graphical desktop of the Full VM Computer `computer` (its
   * ID). Resolves once the desktop has answered; from then on the session's
   * `output` carries what the desktop sends and `write` sends to the
   * desktop, both the Remote Framebuffer protocol, version 3.8 (RFC 6143),
   * as raw bytes. The desktop speaks first, and its security type is None:
   * the session's grant is the authority. A caller asks for a screen size
   * within that protocol. On a sleeping Computer the session wakes the
   * Computer, and it keeps the Computer awake as an open terminal does.
   *
   * The first session starts the desktop, and every session shows the same
   * one. The desktop outlives its sessions and ends when the Computer
   * sleeps. A session is never reattached: a caller that lost one opens
   * another and finds the same desktop. The session rides the connection
   * that carries the Computer's terminals, encrypted to the endpoint inside
   * the Computer. The stream opens only once the session is created, so a
   * session that IDYL refuses never reaches the Computer.
   *
   * @param computer the Computer's ID
   * @throws {@link ComputerNoDesktopError} the Computer has no desktop
   * @throws {@link ApiError} IDYL refuses the session, with
   *   `ERROR_CODE_FULL_VM_REQUIRED` for a Computer that is not a Full VM
   * @throws {@link ComputerSessionEndedError} the session ended before it
   *   opened
   * @throws {@link ComputerEndpointUnavailableError} the Computer started
   *   but its endpoint never answered
   * @throws {@link FrameError} the endpoint's first frame cannot be read, or
   *   its `opened` carries more than the session
   * @throws {@link TransportError} a request to IDYL does not complete
   * @throws {@link SessionTrustError} the connector cannot get ready, as
   *   {@link ComputerConnector.ready} rejects
   * @throws DOMException a `TimeoutError` when the endpoint does not answer
   *   in time, or an `AbortError` when `close` is called first
   * @throws Error the desktop did not start, the endpoint refuses the
   *   session, or the connection to the Computer, or between the client and
   *   IDYL, ends before the session opens
   */
  openDesktop(computer: string): Promise<ComputerDesktopStream>;
  /**
   * Looks at the graphical desktop that the Full VM Computer `computer` (its
   * ID) already runs, as a page that shows many Computers does. The stream
   * is that of {@link ComputerConnector.openDesktop} and shows the same
   * desktop.
   *
   * A view never starts the desktop, never wakes the Computer and never
   * keeps it awake, and causes no save. It ends when it is closed or when
   * the Computer sleeps, which an open view does not delay.
   *
   * What is written to a view reaches the desktop, as on every desktop
   * stream. A caller that only looks writes the protocol's handshake and its
   * requests for updates, and must send no key or pointer event: the SDK
   * does not filter them. Work in the desktop belongs in a session of
   * `openDesktop`, which keeps the Computer awake.
   *
   * @param computer the Computer's ID
   * @throws {@link ComputerDesktopNotRunningError} the Computer's desktop
   *   does not run: nobody has opened it since the Computer started, or the
   *   Computer has none
   * @throws {@link ComputerNotAwakeError} the Computer is not awake
   * @throws {@link ApiError} IDYL refuses the session, with
   *   `ERROR_CODE_FULL_VM_REQUIRED` for a Computer that is not a Full VM, or
   *   `ERROR_CODE_SESSION_BUDGET_EXCEEDED` when too many views of the
   *   Computer are open
   * @throws {@link ComputerSessionEndedError} the session ended before it
   *   opened
   * @throws {@link ComputerEndpointUnavailableError} the Computer is awake
   *   but its endpoint never answered
   * @throws {@link FrameError} the endpoint's first frame cannot be read, or
   *   its `opened` carries more than the session
   * @throws {@link TransportError} a request to IDYL does not complete
   * @throws {@link SessionTrustError} the connector cannot get ready, as
   *   {@link ComputerConnector.ready} rejects
   * @throws DOMException a `TimeoutError` when the endpoint does not answer
   *   in time, or an `AbortError` when `close` is called first
   * @throws Error the endpoint refuses the session, as one that does not
   *   offer views does, or the connection to the Computer, or between the
   *   client and IDYL, ends before the session opens
   */
  viewDesktop(computer: string): Promise<ComputerDesktopStream>;
  /**
   * The connector's {@link ListeningState}, as its listeners were last
   * told it; `undefined` while its first attempt to listen is in flight.
   * It stays `listening` while a stream that ended is opened again at once.
   * A wait reads what it waits for less often while a stream carries
   * events, and more often while none does, whatever this value says.
   */
  readonly listening: ListeningState | undefined;
  /**
   * Calls `listener` with each change to the Computers of the Account's
   * default Namespace, the Computers the client reaches, and with each
   * start and stop of the event stream. The connector listens from
   * {@link ComputerConnector.ready} or its first session on, and no call
   * waits for the listening to start.
   *
   * @returns the function that removes the listener
   */
  listen(listener: ChangeListener): () => void;
  /** Ends every connection, and the event stream. */
  close(): void;
}

/**
 * The events that end a wait's pause for a change `matches` accepts, from
 * `connector`'s event stream, counted as carrying them only while its watch
 * is of `namespace` when one is named; `undefined` for a connector this
 * package did not build.
 */
export function connectorWaitEvents(
  connector: ComputerConnector,
  namespace: string | undefined,
  matches: (change: ComputerChange) => boolean,
): WaitEvents | undefined {
  return connector instanceof Connector
    ? connector.waitEvents(matches, namespace)
    : undefined;
}

/** Builds a connector. */
export function computerConnector(
  options: ComputerConnectorOptions,
): ComputerConnector {
  return new Connector(options);
}

class Connector implements ComputerConnector {
  readonly #o: ComputerConnectorOptions;
  readonly #floor: TrustFloor;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Set<(m: WorkerToPage) => void>();
  readonly #lanes = new Map<string, Promise<Lane>>();
  // Keyed by connectionKey: a Computer's session endpoint and its System
  // Console endpoint each have a connection of their own.
  readonly #connections = new Map<string, Promise<Connection>>();
  readonly #known = new Map<string, ComputerSessionEndpoint>();
  readonly #sessions = new Map<string, Set<string>>();
  // The sessions being reattached, keyed by Computer and session ID: each
  // is told when a renewal answers that the platform no longer holds it.
  readonly #reattaching = new Map<string, () => void>();
  // Recent events, so a wait that starts after its request was sent still
  // sees an event the Worker sent with the reply. The count so far is where
  // such a wait starts from.
  readonly #log: { readonly seq: number; readonly message: WorkerToPage }[] =
    [];
  #seq = 0;
  #ref = 1;
  #account = "";
  // The Worker's certificate request, once the Worker has started. The
  // Worker's key outlives every dock.
  #started: Promise<Uint8Array> | undefined;
  // The dock in use, or the one being made. It is dropped when the dock or
  // its certificate ends, so the next session docks again.
  #ready:
    | {
        readonly canCreate: Promise<unknown>;
        readonly docked: Promise<Docked>;
      }
    | undefined;
  // The edge's earliest time to dock again, from the last dock's end.
  #notBeforeMs = 0;
  #renewer: ReturnType<typeof setTimeout> | undefined;
  #upkeep: ReturnType<typeof setTimeout> | undefined;
  // Where new work goes. Its certificate is always current.
  #current: Docked | undefined;
  readonly #docks = new Map<number, Docked>();
  // Opens past admission whose stream is not open yet.
  #opening = 0;
  // The last credentials issued, and whether the last dock tried on them
  // failed.
  #held: Credentials | undefined;
  #refused = false;
  // Why the issuer's last answer brought no certificate, how many in a row,
  // when work that needs one may ask again, and when the background does.
  #failure: Error | undefined;
  #failures = 0;
  #needed = 0;
  #again = 0;
  // Aborted by close, which ends every read of an unbound session.
  #closing = new AbortController();
  readonly #changes: Listening;

  constructor(options: ComputerConnectorOptions) {
    this.#o = options;
    this.#changes = new Listening({
      docked: async () => {
        const {
          dock,
          trust,
          certificate: { chain },
          serviceLaneProfile,
        } = await this.#state(this.#again);
        return {
          dock,
          chain,
          serviceLaneProfile,
          service: eventService(trust),
        };
      },
      request: (request) => this.#request(request),
      listen: (listener) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
      releaseDock: (dock) => {
        const state = this.#docks.get(dock);
        if (state !== undefined) this.#released(state, 0);
      },
      createWatch: () => this.#o.api.createWatch(),
    });
    // The default floor opens its database now, at page load, so a dock's
    // floor read is one transaction.
    this.#floor = options.trustFloor ?? defaultTrustFloor();
    options.worker.addEventListener("message", (event) => {
      const message = event.data;
      if (message.type === "reply") {
        const pending = this.#pending.get(message.ref);
        if (pending === undefined) return;
        this.#pending.delete(message.ref);
        if (message.error === undefined) pending.resolve(message.value);
        else pending.reject(new Error(message.error));
        return;
      }
      this.#log.push({ seq: ++this.#seq, message });
      if (this.#log.length > 256) this.#log.shift();
      for (const listener of [...this.#listeners]) listener(message);
    });
  }

  /**
   * Starts the Worker, obtains the client certificate and the Zone's
   * trust, and docks. Call it at page load; an open can request its session while the
   * dock is being made.
   */
  ready(): Promise<void> {
    return this.#listen(this.#state());
  }

  #listen(docked: Promise<Docked>): Promise<void> {
    const closing = this.#closing.signal;
    const ready = docked.then(() => undefined);
    // Listening follows the dock and never holds it up.
    void ready.then(
      () => {
        if (!closing.aborted) this.#changes.start();
      },
      () => undefined,
    );
    return ready;
  }

  get listening(): ListeningState | undefined {
    return this.#changes.listening;
  }

  listen(listener: ChangeListener): () => void {
    return this.#changes.subscribe(listener);
  }

  /**
   * The events that end a wait's pause for a change `matches` accepts, and
   * for every `reread`, for the waits of the Computer client.
   */
  waitEvents(
    matches: (change: ComputerChange) => boolean,
    namespace?: string,
  ): WaitEvents {
    return this.#changes.waitEvents(matches, namespace);
  }

  #startup(due = this.#needed) {
    const now = Date.now();
    const current = this.#current;
    if (current && current.certificate.notAfterMs <= now) this.#retire(current);
    if (this.#ready === undefined) {
      // The credentials of a lost dock admit the next one. Ask for others
      // when less than the first pause is left of them, or once a dock on
      // them failed, unless the issuer cannot be asked yet.
      const failure = this.#failure;
      const paused = failure !== undefined && now < due;
      const spare = paused ? 0 : this.#refused ? Infinity : FIRST_PAUSE_MS;
      const last = this.#held;
      const held =
        last && last.certificate.notAfterMs - now > spare ? last : undefined;
      if (paused && !held) throw failure;
      const wait = this.#notBeforeMs - now;
      const backoff = wait > 0 ? delay(wait, this.#closing.signal) : undefined;
      const trust = held ? Promise.resolve(held.trust) : this.#verifiedTrust();
      const docked = this.#dock(held, undefined, undefined, trust, backoff);
      // The edge's backoff also gates placement so a grant never spends
      // its lifetime waiting for a connection attempt to be allowed.
      // Once a request has failed, an open needs proof of admission
      // before it spends a session grant.
      const canCreate = failure
        ? docked
        : Promise.race([Promise.all([trust, backoff]), docked]);
      void canCreate.catch(() => undefined);
      const ready = { canCreate, docked };
      this.#ready = ready;
      docked.catch((error: unknown) => {
        if (this.#ready !== ready) return;
        this.#ready = undefined;
        // One issued in the last minute is not what the edge refused.
        this.#refused = !!held && Date.now() > this.#needed;
        // A transient refusal also paces a connector without a first dock.
        if (
          !held &&
          (this.#failure || passing(error) || retryAfter(error) > 0)
        ) {
          this.#failed(error);
          this.#redock();
        }
      });
    }
    return this.#ready;
  }

  async #state(due?: number): Promise<Docked> {
    return await this.#startup(due).docked;
  }

  /**
   * Gets ready to open sessions on `computer` at once: the lane to its last
   * known place and, when it is awake there, the connection to it.
   */
  prepare(computer: string): void {
    const known = this.#known.get(computer) ?? this.#recall(computer);
    if (known === undefined) return;
    this.#known.set(computer, known);
    void this.#connection(computer, "endpoint", known).catch(() => undefined);
  }

  /**
   * Opens a session on `computer`. Resolves once its stream is open; the
   * session's output, exit and save result arrive on its `output`.
   */
  open(
    computer: string,
    open: SessionOpen,
    options: SessionOpenOptions = {},
  ): Promise<ComputerSessionStream> {
    const mode: string = open.mode;
    if (mode === "system-console") {
      return Promise.reject(
        new TypeError("a system-console session opens with openSystemConsole"),
      );
    }
    if (mode === "desktop") {
      return Promise.reject(
        new TypeError("a desktop session opens with openDesktop"),
      );
    }
    if (mode === "desktop-view") {
      return Promise.reject(
        new TypeError("a desktop-view session opens with viewDesktop"),
      );
    }
    const { signal } = options;
    if (signal !== undefined) return this.#openWithin(computer, open, signal);
    return open.waitUntilReady === true
      ? this.#openWhenReady(computer, open, undefined)
      : this.#open(computer, open);
  }

  /**
   * Opens `open` on `computer` unless `signal` aborts first, when the open
   * rejects with its reason and a session that opens afterwards is closed.
   * Nothing is sent when it has already aborted.
   */
  async #openWithin(
    computer: string,
    open: SessionOpen,
    signal: AbortSignal,
  ): Promise<SessionStream> {
    signal.throwIfAborted();
    const opening =
      open.waitUntilReady === true
        ? this.#openWhenReady(computer, open, signal)
        : this.#open(computer, open, signal);
    try {
      return await abortable(opening, signal);
    } catch (error) {
      // The caller has left: a session that opens later is closed.
      opening.then(
        (late) => {
          late.close();
        },
        () => undefined,
      );
      throw error;
    }
  }

  /**
   * Opens a session that waits until the Computer's machine is ready, as
   * {@link SessionOpen.waitUntilReady} describes: each attempt is a whole
   * open, with its own session create and request ID, and resolves once
   * the endpoint has answered. An attempt the endpoint answered
   * `machine_not_ready` is closed, its session cancelled as one the
   * endpoint refused before it started, and another follows at once while
   * the agent held it at least {@link WAIT_UNTIL_READY_MIN_HOLD_MS}, no
   * more than {@link WAIT_UNTIL_READY_BOUND_MS} has passed since the first
   * began, and neither `signal` nor the connector's close has ended the
   * wait. An `unsupported` answer is an agent older than the option.
   */
  async #openWhenReady(
    computer: string,
    open: SessionOpen,
    signal: AbortSignal | undefined,
  ): Promise<SessionStream> {
    const closing = this.#closing.signal;
    let started: number | undefined;
    for (;;) {
      const begun = Date.now();
      started ??= begun;
      const session = await this.#open(computer, open, signal);
      let answer: SessionOutput | undefined;
      try {
        const answered = abortable(session.answer(), closing);
        answer = await (signal === undefined
          ? answered
          : abortable(answered, signal));
      } catch (error) {
        session.close();
        throw error;
      }
      if (answer?.type !== "error") return session;
      if (answer.code === "unsupported") {
        session.close();
        throw new ComputerWaitUntilReadyUnsupportedError();
      }
      if (answer.code !== "machine_not_ready") return session;
      const ended = Date.now();
      if (
        signal?.aborted === true ||
        closing.aborted ||
        ended - begun < WAIT_UNTIL_READY_MIN_HOLD_MS ||
        ended - started >= WAIT_UNTIL_READY_BOUND_MS
      ) {
        return session;
      }
      session.close();
    }
  }

  /**
   * Opens the System Console of `computer`. Resolves once its endpoint has
   * answered `opened`; its raw bytes then arrive on its `output`.
   */
  async openSystemConsole(
    computer: string,
    options: ComputerSystemConsoleOptions = {},
  ): Promise<ComputerSystemConsoleStream> {
    const session = await this.#open(computer, {
      mode: "system-console",
      ...(options.quietBoot === true ? { quietBoot: true } : {}),
    });
    return await systemConsole(session);
  }

  /**
   * Opens the desktop of `computer`. Resolves once its endpoint has
   * answered `opened`; its raw bytes then arrive on its `output`.
   */
  async openDesktop(computer: string): Promise<ComputerDesktopStream> {
    return await desktop(await this.#open(computer, { mode: "desktop" }));
  }

  /**
   * Looks at the desktop `computer` already runs, as `openDesktop` opens
   * one.
   */
  async viewDesktop(computer: string): Promise<ComputerDesktopStream> {
    return await desktop(await this.#open(computer, { mode: "desktop-view" }));
  }

  /**
   * Opens a `files` session on `computer`. Resolves once its stream is
   * open; its listings arrive on `handlers`.
   */
  async openFiles(
    computer: string,
    handlers: FilesSessionHandlers,
  ): Promise<ComputerFilesSession> {
    return filesSession(
      await this.#open(computer, { mode: "files" }),
      handlers,
    );
  }

  /**
   * Opens `open` on `computer`. `signal` says when its caller has left; what
   * is under way goes on, for `#openWithin` to close.
   */
  async #open(
    computer: string,
    open: StreamOpen,
    signal?: AbortSignal,
  ): Promise<SessionStream> {
    // The stream and the create are judged before anything is sent, so a
    // refused open neither wakes the Computer nor reaches it.
    validateSessionOpen(open);
    // A System Console rides a connection of its own, to the Activation's
    // System Console endpoint; every other mode rides the connection to its
    // session endpoint.
    const target: ConnectionTarget =
      open.mode === "system-console" ? "console" : "endpoint";
    const requestID = crypto.randomUUID();
    const request = this.#createFor(requestID, {
      mode: open.mode,
      ...(open.quietBoot === true ? { quietBoot: true } : {}),
    });
    const closing = this.#closing.signal;
    const { ready } = await this.#admission();
    // Count this open before its create, even when its placement is unknown
    // or its dock is still being made.
    this.#opening++;
    let held = this.#reserve();
    try {
      // The stream of a desktop, or of a view of one, opens only once its
      // session is created, so one that IDYL refuses never reaches the
      // endpoint. It waits for the create as an open with no remembered
      // placement does.
      const remembered =
        open.mode === "desktop" || open.mode === "desktop-view"
          ? undefined
          : (this.#known.get(computer) ?? this.#recall(computer));
      const created = this.#o.api.createSession(
        computer,
        request,
        () => !closing.aborted && signal?.aborted !== true,
      );
      try {
        // Every stream waits for admission. A remembered placement lets the
        // stream open while the create is pending, but a refused create
        // still ends the wait immediately.
        const admitted: Promise<unknown> =
          remembered === undefined
            ? Promise.all([ready, created])
            : new Promise<void>((resolve, reject) => {
                void ready.then(resolve, reject);
                void created.catch(reject);
              });
        await abortable(admitted, closing);
        closing.throwIfAborted();
      } catch (error) {
        // No stream has opened. A grant that arrives after the failure is
        // still ours to release.
        void created
          .then((s) => this.#o.api.cancelSession(computer, s.id))
          .catch(() => undefined);
        throw error;
      }
      // A pending answer bound to its Activation carries its endpoint as a
      // ready one does; the endpoint holds the stream until the grant is
      // installed, so either is connected to at once. Only a pending answer
      // without its endpoint is read again, until the session is bound.
      const placed = (session: ServedSession): ComputerSessionEndpoint => {
        const endpoint = sessionEndpoint(session);
        this.#remember(computer, endpoint);
        this.#track(computer, session.id);
        return endpoint;
      };
      let pending: PendingOpen | undefined;
      const answered = created.then((initial) => {
        if (!unbound(initial)) return placed(initial);
        const stop = new AbortController();
        const signal = AbortSignal.any([closing, stop.signal]);
        const read = this.#bound(computer, initial, signal);
        if (
          remembered !== undefined &&
          (open.mode === "shell" || open.mode === "exec") &&
          initial.computer === computer &&
          initial.spec.idempotencyKey === requestID &&
          initial.spec.endpoint?.mode === open.mode
        ) {
          pending = {
            stop,
            closing,
            reopen: async () => {
              // Keep this connection's dock through the detached interval.
              const state = this.#docks.get(connection.dock);
              if (state) state.streams++;
              try {
                const bound = await read;
                const endpoint = bound.status.endpoint;
                if (
                  bound.status.phase !== "ready" ||
                  bound.spec.endpoint?.mode !== open.mode ||
                  endpoint?.requestId !== requestID ||
                  endpoint.mode !== open.mode ||
                  endpoint.epoch !== connection.epoch ||
                  endpoint.placement.node !== connection.node
                ) {
                  // The original refusal remains the answer while the
                  // connector is open; a closed connector reads this error.
                  throw new Error(
                    "the pending session is not ready on this connection",
                  );
                }
                await this.#replacePath(
                  connection,
                  requestID,
                  open,
                  session,
                  signal,
                );
              } finally {
                this.#released(state);
              }
            },
          };
        }
        return read.then(placed);
      });
      answered.catch(() => undefined);
      // A session event for this session makes the read that tells whether it
      // failed at once, while its connection is made and its stream answered.
      const failure = this.#endedOnEvent(computer, created);
      const watched = Promise.race([answered, failure.ended]);
      watched.catch(() => undefined);
      // The client connects where it last saw the Computer; with no place
      // known it waits for the create. The endpoint's certificate must name
      // an Activation epoch at least the one known, so a command never
      // reaches an earlier Activation.
      const known = this.#known.get(computer) ?? remembered ?? (await answered);
      const limit = { at: 0 };
      const connect = (
        at: ComputerSessionEndpoint,
        fresh = false,
      ): Promise<Connection> => {
        if (held !== this.#current) {
          this.#released(held);
          held = this.#reserve();
        }
        return this.#establish(computer, target, at, watched, limit, fresh);
      };
      const stream = (): Promise<SessionStream> =>
        this.#stream(computer, target, connection, requestID, open, created);
      let connection: Connection;
      let session: SessionStream;
      try {
        try {
          // A create that answers another place ends the attempt on the
          // remembered one at once.
          connection = await connect(known);
        } catch (first) {
          // Without a certificate no other place can be reached either.
          if (first instanceof CreateFailure || first === this.#failure)
            throw first;
          // The place the client knew is stale: the create says where it is.
          const endpoint = await watched;
          if (sameEndpoint(endpoint, known)) throw first;
          connection = await connect(endpoint, true);
        }
        try {
          session = await stream();
        } catch (error) {
          // A connection that closed before the stream could be opened on it
          // carried nothing of the session: the open connects once more.
          if (!connection.closed) throw error;
          connection = await connect(this.#known.get(computer) ?? known, true);
          session = await stream();
        }
      } catch (error) {
        failure.stop();
        throw await this.#unopened(computer, created, error);
      }
      // An open that waits until the machine is ready sets no limit of its
      // own on the endpoint's answer, which comes only once the machine is
      // ready or the endpoint's own hold has passed.
      if (open.waitUntilReady !== true) {
        session.answerBy(limit.at, () => this.#late(computer, created));
      }
      // Resume idle upkeep only once the endpoint has answered the open.
      session.onSettled((opened) => {
        failure.stop();
        const state = this.#current;
        if (opened && state?.idle) {
          state.idle = false;
          this.#schedule(state, 0);
        } else if (opened && !state) this.#redock();
      });
      failure.ended.catch((error: unknown) => {
        session.fail(error);
      });
      created.then(
        (served) => {
          session.served(served.id, pending);
        },
        (error: unknown) => {
          session.fail(error);
        },
      );
      // The answer names where the session's grant is installed, which
      // decides whether a stream not yet answered is sent again there. A
      // stream sent before the answer is ended at once by a session that
      // ended before it opened, as a refused create ends it.
      answered.then(
        (endpoint) => {
          session.answered(endpoint);
        },
        (error: unknown) => {
          session.unanswered(error);
        },
      );
      return session;
    } finally {
      this.#opening--;
      this.#released(held);
    }
  }

  /** The valid create of the session `requestID` names, at `endpoint`. */
  #createFor(
    requestID: string,
    endpoint: NonNullable<CreateComputerSessionRequest["endpoint"]>,
  ): CreateComputerSessionRequest {
    const request: CreateComputerSessionRequest = {
      operation: "shell",
      attachment: "endpoint",
      endpoint,
      idempotencyKey: requestID,
      client: this.#o.client ?? "sdk",
    };
    validateCreateComputerSessionRequest(request);
    return request;
  }

  /**
   * Waits until the dock admits a session's create, docking again when the
   * dock ended, and returns `ready`, the wait for the dock itself. A dock
   * that was admitted and then ended is replaced once before a create is
   * sent; a failed admission keeps its own error.
   */
  async #admission(): Promise<{ readonly ready: Promise<void> }> {
    const closing = this.#closing.signal;
    for (let attempt = 0; ; attempt++) {
      const startup = this.#startup();
      const ready = this.#listen(startup.docked);
      await abortable(startup.canCreate, closing);
      closing.throwIfAborted();
      if (this.#ready === startup) return { ready };
      await ready;
      closing.throwIfAborted();
      if (attempt === 1) {
        throw new Error("the dock ended before the session was requested");
      }
    }
  }

  /**
   * Sends the stream of `session` once more, on a connection to `endpoint`,
   * where the create installed the session's grant: an Activation later
   * than the one `from`, the connection the stream was first sent on,
   * serves. A connection to the Computer that already serves that
   * Activation is used; otherwise one is made there and replaces `from`,
   * which is closed. The stream carries the same open, then the frames the
   * session kept, and `session` continues on it.
   *
   * The session's grant is installed for the Activation `endpoint` names
   * and no other, and an endpoint holds a stream until the grant it names
   * is installed there, so the endpoint the stream first reached could not
   * admit it. The stream sent again names the same request ID, whose grant
   * the endpoint admits once, and a session runs its process once: a
   * command never runs twice.
   *
   * It runs within the open's deadline: `signal` aborts when the session
   * is closed, fails, or is given up on. A connection made here and not
   * yet established is closed then, and a session aborted before its
   * stream was sent again is cancelled, since no endpoint holds its
   * stream. Any other failure rejects as an open whose connection was not
   * made does.
   */
  async #resend(
    computer: string,
    target: ConnectionTarget,
    from: Connection,
    endpoint: ComputerSessionEndpoint,
    requestID: string,
    open: StreamOpen,
    session: SessionStream,
    created: Promise<ServedSession>,
    signal: AbortSignal,
  ): Promise<void> {
    // The connection made here, until it is established.
    let dialed = undefined as Promise<Connection> | undefined;
    let held = this.#reserve();
    try {
      let connection = await this.#serving(
        computer,
        target,
        from,
        endpoint,
        signal,
      );
      if (connection === undefined) {
        this.#released(held);
        held = this.#reserve();
        connection = await abortable(
          this.#reach(computer, target, endpoint, true, (opened) => {
            dialed = opened;
            signal.throwIfAborted();
          }),
          signal,
        );
        dialed = undefined;
        if (!from.closed) this.#drop(computer, target, Promise.resolve(from));
      }
      await this.#replacePath(connection, requestID, open, session, signal);
    } catch (error) {
      if (dialed) this.#drop(computer, target, dialed);
      if (!signal.aborted) throw await this.#unopened(computer, created, error);
      void created
        .then((served) => {
          this.#sessions.get(computer)?.delete(served.id);
          return this.#o.api.cancelSession(computer, served.id);
        })
        .catch(() => undefined);
      throw error;
    } finally {
      this.#released(held);
    }
  }

  /**
   * The open connection to `computer` other than `from` that serves the
   * Activation `endpoint` names or a later one, once established; or
   * `undefined` when there is none.
   */
  async #serving(
    computer: string,
    target: ConnectionTarget,
    from: Connection,
    endpoint: ComputerSessionEndpoint,
    signal: AbortSignal,
  ): Promise<Connection | undefined> {
    const current = this.#connections.get(connectionKey(computer, target));
    if (current === undefined) return undefined;
    const connection = await abortable(current, signal).catch(
      (error: unknown) => {
        if (signal.aborted) throw error;
        return undefined;
      },
    );
    if (connection === undefined || connection === from || connection.closed)
      return undefined;
    const served = await abortable(connection.established, signal).catch(
      (error: unknown) => {
        if (signal.aborted) throw error;
        return 0;
      },
    );
    return served >= endpoint.epoch ? connection : undefined;
  }

  /**
   * Connects to the Computer at `at`, telling `began` of each connection it
   * starts, and resolves once one is established. When the dock ends first,
   * or its certificate does, the connection has carried nothing of a
   * session, so it is made once more on a current dock.
   */
  async #reach(
    computer: string,
    target: ConnectionTarget,
    at: ComputerSessionEndpoint,
    fresh: boolean,
    began: (opened: Promise<Connection>) => void,
  ): Promise<Connection> {
    for (let again = false; ; again = true) {
      try {
        const opened = this.#connection(computer, target, at, fresh);
        began(opened);
        const connection = await opened;
        await connection.established;
        return connection;
      } catch (error) {
        if (again || !(error instanceof DockEnded)) throw error;
      }
    }
  }

  /**
   * Connects to the Computer at `at` and waits until the connection is
   * established. `limit.at`, in milliseconds since the epoch, is when the
   * attempt runs out: it then rejects with a `TimeoutError` `DOMException`
   * and the connection is closed, so the next open connects afresh. A
   * connection made once more on another dock is an attempt of its own. The
   * session's create is watched beside it: a create that fails, or answers
   * the session ended, ends the attempt at once with a
   * {@link CreateFailure} carrying why, and one that answers another place
   * than `at` ends an attempt that is not `fresh`.
   */
  async #establish(
    computer: string,
    target: ConnectionTarget,
    at: ComputerSessionEndpoint,
    answered: Promise<ComputerSessionEndpoint>,
    limit: { at: number },
    fresh = false,
  ): Promise<Connection> {
    let latest: Promise<Connection> | undefined;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<Connection>((resolve, reject) => {
        answered.then(
          (endpoint) => {
            if (!fresh && !sameEndpoint(endpoint, at))
              reject(new Error("the create answered another place"));
          },
          (cause: unknown) => {
            reject(new CreateFailure(cause));
          },
        );
        this.#reach(computer, target, at, fresh, (opened) => {
          latest = opened;
          // The attempt was given up while its dock was ending.
          if (over) {
            this.#drop(computer, target, opened);
            throw new DockEnded();
          }
          clearTimeout(timer);
          limit.at = Date.now() + OPEN_WAIT_MS;
          timer = setTimeout(() => {
            reject(
              new DOMException(
                `the Computer connection was not established within ${String(OPEN_WAIT_MS)} ms`,
                "TimeoutError",
              ),
            );
          }, OPEN_WAIT_MS);
        }).then(resolve, reject);
      });
    } catch (error) {
      if (latest && !(error instanceof CreateFailure))
        this.#drop(computer, target, latest);
      throw error;
    } finally {
      over = true;
      clearTimeout(timer);
    }
  }

  /**
   * What an open whose connection was not made, or whose stream was not
   * sent, rejects with. A create that
   * failed, or answered the session ended, ends it with its own failure.
   * Otherwise the session, once its create has answered, is read once: a
   * session in a final phase ends the open with a
   * {@link ComputerSessionEndedError} and its reason, and any other with
   * `error`. The session is no longer renewed and is cancelled, since
   * nothing will use it; cancelling a session already final changes
   * nothing.
   */
  async #unopened(
    computer: string,
    created: Promise<ServedSession>,
    error: unknown,
  ): Promise<unknown> {
    if (error instanceof CreateFailure) return error.cause;
    const served = await created.catch(() => undefined);
    if (served === undefined) return error;
    this.#sessions.get(computer)?.delete(served.id);
    const ended = await this.#endedNow(computer, served.id);
    void this.#o.api.cancelSession(computer, served.id).catch(() => undefined);
    return ended ?? error;
  }

  /**
   * Follows the connector's events for the session `created` answers: each
   * `session` event for it, and each `reread`, reads it once, and `ended`
   * rejects with a {@link ComputerSessionEndedError} when it is final, until
   * `stop` is called. Nothing else rejects it.
   */
  #endedOnEvent(
    computer: string,
    created: Promise<ServedSession>,
  ): { readonly ended: Promise<never>; readonly stop: () => void } {
    let stopped = false;
    let remove: (() => void) | undefined;
    const ended = new Promise<never>((_, reject) => {
      void created.then(
        (served) => {
          if (stopped) return;
          remove = this.#changes.subscribe({
            onChange: (change) => {
              if (
                change.part !== "reread" &&
                !(change.part === "session" && change.id === served.id)
              ) {
                return;
              }
              void this.#endedNow(computer, served.id).then((error) => {
                if (error !== undefined && !stopped) reject(error);
              });
            },
          });
        },
        () => undefined,
      );
    });
    ended.catch(() => undefined);
    return {
      ended,
      stop: () => {
        stopped = true;
        remove?.();
      },
    };
  }

  /**
   * What a stream the endpoint did not answer in time fails with: once its
   * create has answered, the session is read once, and a session in a final
   * phase fails it with a {@link ComputerSessionEndedError} and its reason;
   * otherwise a `TimeoutError` `DOMException`.
   */
  async #late(
    computer: string,
    created: Promise<ServedSession>,
  ): Promise<unknown> {
    const served = await created.catch(() => undefined);
    return (
      (served && (await this.#endedNow(computer, served.id))) ??
      new DOMException(
        `the endpoint did not answer the session's open within ${String(OPEN_WAIT_MS)} ms`,
        "TimeoutError",
      )
    );
  }

  /**
   * One read of the session `id`: a {@link ComputerSessionEndedError} when
   * it is in a final phase, and `undefined` when it is not or the read
   * fails. The read cannot hold an open: the client's transport bounds
   * every request by its request timeout, 30 s unless the client states
   * another, and a read that runs out reads as not final.
   */
  async #endedNow(
    computer: string,
    id: string,
  ): Promise<ComputerSessionEndedError | undefined> {
    try {
      const read = await this.#o.api.readSession(
        computer,
        id,
        this.#closing.signal,
      );
      const phase = read.status.phase;
      if (!isEndedPhase(phase)) return undefined;
      return new ComputerSessionEndedError({
        session: read.id,
        phase,
        ...(read.status.reason === undefined
          ? {}
          : { reason: read.status.reason }),
      });
    } catch {
      return undefined;
    }
  }

  /**
   * Forgets the connection `opened` and asks the Worker to close it, once
   * it has a handle, so a connection that was never established is not
   * reused.
   */
  #drop(
    computer: string,
    target: ConnectionTarget,
    opened: Promise<Connection>,
  ): void {
    const key = connectionKey(computer, target);
    if (this.#connections.get(key) === opened) {
      this.#connections.delete(key);
    }
    void opened.then(
      (connection) => {
        connection.closed = true;
        this.#listeners.delete(connection.listener);
        for (const s of connection.streams.values()) s.ended(true);
        this.#released(
          this.#docks.get(connection.dock),
          connection.streams.size,
        );
        connection.streams.clear();
        this.#closeComputer(connection.dock, connection.handle);
      },
      () => undefined,
    );
  }

  /**
   * Reads `session`, which its create answered pending without its
   * endpoint, until it is bound or in another phase, and resolves to it
   * then. The platform holds a session unbound while the Computer's
   * previous Activation is released, as after the Computer went to sleep,
   * and while the Computer's wake runs, as while its files are fetched; it
   * fails a session still pending at the session's `readyBy`, which moves
   * forward while the wake makes progress. The reads therefore go on until
   * the latest `readyBy` read has passed by {@link READY_BY_GRACE_MS}, and
   * never end before {@link BIND_WAIT_MS}, which is also the bound when no
   * answer states a `readyBy`. They pause by
   * {@link sessionPlacementPauses}; a read that meets a network
   * failure, HTTP 429 or a server error is tried again at the next pause,
   * and any other refusal rejects at once. A session still unbound once the
   * bound passed rejects with a `TimeoutError` `DOMException`, and `close`
   * ends the reads at once with an `AbortError`.
   */
  async #bound(
    computer: string,
    session: ServedSession,
    signal: AbortSignal = this.#closing.signal,
  ): Promise<ServedSession> {
    const started = Date.now();
    let current = session;
    let readyBy = instant(session.status.readyBy);
    let until = boundBy(readyBy, started);
    const pauses = sessionPlacementPauses();
    for (;;) {
      try {
        await pollUntil<ServedSession>(
          {
            timeoutMs: Math.max(0, until - Date.now()),
            signal,
          },
          {
            events: this.#changes.waitEvents(
              (change) => change.part === "session" && change.id === session.id,
            ),
            initial: current,
            read: async (signal) => {
              try {
                current = await this.#o.api.readSession(
                  computer,
                  session.id,
                  signal,
                );
              } catch (error) {
                if (signal.aborted || !passing(error)) throw error;
              }
              return current;
            },
            met: (read) => !unbound(read),
            timeoutMessage: () =>
              readyBy === undefined
                ? `computer session ${session.id} was not bound to an Activation within ${String(BIND_WAIT_MS)} ms`
                : `computer session ${session.id} was not bound to an Activation by its ready-by time ${rfc3339Seconds(readyBy)}`,
            pauses: (streaming, elapsedMs) =>
              Math.max(
                0,
                Math.min(pauses(streaming, elapsedMs), until - Date.now()),
              ),
          },
        );
        if (
          current.id !== session.id ||
          current.computer !== computer ||
          current.spec.idempotencyKey !== session.spec.idempotencyKey
        ) {
          throw new Error("the session read answered a different request");
        }
        return current;
      } catch (error) {
        // A wait that ran out goes on only when a read moved the session's
        // readyBy, and with it the bound, forward.
        if (!(error instanceof DOMException) || error.name !== "TimeoutError")
          throw error;
        const moved = instant(current.status.readyBy);
        if (moved === undefined || (readyBy !== undefined && moved <= readyBy))
          throw error;
        readyBy = moved;
        const next = boundBy(readyBy, started);
        if (next <= until) throw error;
        until = next;
      }
    }
  }

  /** Ends every connection, the event stream and the dock. */
  close(): void {
    this.#changes.stop();
    clearTimeout(this.#renewer);
    this.#closing.abort();
    for (const stop of this.#reattaching.values()) stop();
    this.#closing = new AbortController();
    clearTimeout(this.#upkeep);
    this.#ready = undefined;
    this.#current = undefined;
    this.#held = undefined;
    this.#issued();
    this.#connections.clear();
    for (const dock of this.#docks.keys()) this.#closeDock(dock);
    this.#docks.clear();
  }

  /** Starts the Worker once; resolves to its certificate request. */
  #start(): Promise<Uint8Array> {
    if (this.#started === undefined) {
      const started = (async () => {
        const key = new Promise<Uint8Array>((resolve) => {
          const listener = (m: WorkerToPage): void => {
            if (m.type === "key") {
              this.#listeners.delete(listener);
              resolve(m.certificateRequest);
            }
          };
          this.#listeners.add(listener);
        });
        this.#account = await this.#o.account();
        await this.#request({ type: "start", module: this.#o.module });
        return key;
      })();
      this.#started = started;
      started.catch(() => {
        if (this.#started === started) this.#started = undefined;
      });
    }
    return this.#started;
  }

  /**
   * Holds a verified bundle to the trust floor of its Network and the Zone
   * the client's placement chose, which the bundle was verified to name:
   * an older version is refused, and a newer one raises the floor, in one
   * atomic step. A floor that cannot be read or written refuses the bundle:
   * a rollback is never accepted because the floor was out of reach.
   */
  async #holdToFloor(verified: SessionTrust): Promise<void> {
    try {
      await this.#floor.accept(
        verified.network,
        verified.zone,
        verified.version,
      );
    } catch (error) {
      if (error instanceof SessionTrustError) throw error;
      throw new SessionTrustError("session trust floor is unavailable", {
        cause: error,
      });
    }
  }

  /** Verifies the signed trust for the client’s Zone and enforces its floor. */
  async #verifiedTrust(signal?: AbortSignal): Promise<SessionTrust> {
    const placed = await this.#o.api.sessionTrust(signal);
    if (placed.scope === "") {
      throw new SessionTrustError(
        "the client's placement names no session trust scope",
      );
    }
    const verified = await verifySessionTrust(placed.response, {
      network: this.#o.network,
      zone: placed.scope,
      keys: this.#o.trustKeys,
      minVersion: 0,
      nowMs: Date.now(),
    });
    await this.#holdToFloor(verified);
    return verified;
  }

  // Tends the current dock at `at`. One callback is armed at a time.
  #schedule(state: Docked, at: number): void {
    this.#later(at, () => {
      if (this.#current === state) this.#tend(state);
    });
  }

  #later(at: number, run: () => void): void {
    clearTimeout(this.#upkeep);
    this.#upkeep = setTimeout(run, Math.max(0, at - Date.now()));
  }

  #active(): boolean {
    for (const dock of this.#docks.values()) if (dock.streams > 0) return true;
    return this.#reattaching.size + this.#opening > 0;
  }

  // Reserve synchronously with connection selection. A successor may
  // arrive before the lane, handshake or stream request answers.
  #reserve(): Docked | undefined {
    const state = this.#current;
    if (state && state.streams++ === 0 && state.idle)
      this.#schedule(state, state.certificate.notAfterMs - LAST_MS);
    return state;
  }

  // Whether a lane or a Computer connection can be opened on the dock. The
  // edge refuses both once the dock's certificate has ended. A stream inside
  // a connection already made needs only the dock.
  #admits(state: Docked): boolean {
    return (
      this.#docks.has(state.dock) && Date.now() < state.certificate.notAfterMs
    );
  }

  /** Renews, protects or retires the current dock, as its age asks. */
  #tend(state: Docked): void {
    const now = Date.now();
    const end = state.certificate.notAfterMs;
    // An open can hold a reservation on a dock that has just ended.
    const active = state.streams > 0 || this.#active();
    if (now >= end) {
      this.#retire(state);
      if (active) {
        // An open still on its way docks for itself, and the background
        // follows once its stream is answered.
        if (!state.idle) this.#redock();
      } else if (!this.#changes.observed) this.close();
      return;
    }
    if (!active) {
      // Keep the idle dock available. A session resumes upkeep without
      // waiting for another certificate or handshake.
      state.idle = true;
      this.#schedule(state, end);
      return;
    }
    const last = end - LAST_MS;
    if (now >= last) {
      this.#schedule(state, end);
      if (state.protected) return;
      // The edge keeps a dock's streams past the end once a successor was
      // welcomed. The certificate in use admits one. This is no failure.
      state.protected = true;
      void this.#dock(state, state).catch(() => {
        // A dock with sessions gets another try. An idle one that an open
        // just woke gets this one alone.
        if (this.#current !== state || state.idle) return;
        state.protected = false;
        const again = Math.max(this.#notBeforeMs, Date.now() + 9_000);
        this.#schedule(state, Math.min(end, again));
      });
      return;
    }
    const due = Math.max(this.#again, this.#notBeforeMs);
    const waits = due > now;
    this.#schedule(state, waits ? Math.min(last, due) : last);
    if (waits) return;
    // End the request before the last opening is due.
    void this.#dock(undefined, state, Math.min(LAST_MS, last - now)).catch(
      (error: unknown) => {
        if (this.#current !== state) return;
        this.#failed(error);
        this.#schedule(state, Math.min(last, this.#again));
      },
    );
  }

  /**
   * Docks again in the background while a session is open without a current
   * dock. After {@link BACKGROUND_TRIES} failures only work that needs the
   * dock asks again.
   */
  #redock(): void {
    clearTimeout(this.#upkeep);
    if (this.#active() && this.#failures < BACKGROUND_TRIES)
      this.#later(this.#again, () => {
        if (this.#active()) void this.#state(0).catch(() => undefined);
      });
  }

  /** A certificate request succeeded, or nothing is left to renew. */
  #issued(): void {
    this.#failure = undefined;
    this.#failures = this.#again = 0;
    this.#needed = Date.now() + RENEW_EVERY_MS;
  }

  /** A certificate request failed. One request serves whoever waits. */
  #failed(error: unknown): void {
    this.#failure = asError(error);
    const drawn = 0.5 + Math.random() / 2;
    const pause =
      Math.min(
        (this.#current ? RENEW_PAUSE_MS : FIRST_PAUSE_MS) *
          2 ** this.#failures++,
        RENEW_PAUSE_MAX_MS,
      ) * drawn;
    const asked = retryAfter(error);
    let wait = Math.min(pause, NEEDED_PAUSE_MAX_MS * drawn);
    // Spread a shared deadline in proportion to it.
    if (asked > wait)
      wait = asked + (Math.random() * Math.min(asked, RENEW_PAUSE_MAX_MS)) / 2;
    const now = Date.now();
    this.#needed = now + wait;
    this.#again = now + Math.max(wait, pause);
  }

  // Takes no more work on the dock, and closes it with its last stream. The
  // pace of a renewal ends with the dock it was for. What the issuer asked
  // for still holds.
  #retire(state: Docked): void {
    if (this.#current === state) {
      this.#ready = undefined;
      this.#current = undefined;
      this.#connections.clear();
      this.#failures = 0;
      this.#again = this.#needed;
      clearTimeout(this.#upkeep);
    }
    if (
      state.streams === 0 &&
      (!this.#changes.observed || this.#changes.dock !== state.dock) &&
      this.#docks.delete(state.dock)
    )
      this.#closeDock(state.dock);
  }

  #closeDock(dock: number): void {
    this.#tell({ type: "close-dock", dock });
  }

  #closeComputer(dock: number, computer: number): void {
    this.#tell({ type: "close-computer", dock, computer });
  }

  #released(state: Docked | undefined, count = 1): void {
    if (!state) return;
    state.streams -= count;
    if (this.#current !== state && state.streams === 0) this.#retire(state);
  }

  /**
   * Opens a dock on `held`, or on credentials asked for within `limitMs`,
   * as the successor of `previous` when there is one.
   */
  async #dock(
    held: Credentials | undefined,
    previous?: Docked,
    limitMs = LAST_MS,
    trust?: Promise<SessionTrust>,
    backoff?: Promise<void>,
  ): Promise<Docked> {
    const closing = this.#closing.signal;
    // Trust can fail while the edge is still deferring admission, or the
    // Worker still starting.
    void trust?.catch(() => undefined);
    await backoff;
    let credentials = held;
    if (credentials === undefined) {
      const request = await this.#start();
      const attempt = managedSignal(
        closing,
        limitMs,
        "client certificate renewal timed out",
      );
      try {
        const [certificate, verified] = await abortable(
          Promise.all([
            this.#o.api.certify(request, attempt.signal),
            trust ?? this.#verifiedTrust(attempt.signal),
          ]),
          attempt.signal,
        );
        credentials = { certificate, trust: verified };
      } finally {
        attempt.cleanup();
      }
      // Keep them even if the dock they were for has ended meanwhile.
      this.#held = credentials;
      this.#issued();
    }
    closing.throwIfAborted();
    const { certificate, trust: verified } = credentials;
    const received = Date.now();
    if (
      this.#current !== previous ||
      certificate.notAfterMs <= received ||
      verified.expiresAtMs <= received
    )
      throw new Error("the credentials for the dock expired or changed");
    const since = this.#seq;
    const dock = (await this.#request({
      type: "dock",
      ...present("predecessor", previous?.dock),
      url:
        this.#o.edgeUrl?.(verified.zone) ??
        verified.dataFabric.browserEndpoint ??
        `wss://edge.${verified.zone}.zone.${this.#o.network}/hyperplane/fallback/1`,
      serverName: verified.dataFabric.endpoint.replace(/:\d+$/, ""),
      edgeId: verified.dataFabric.serverId,
      edgeRoots: verified.dataFabric.serverRoots,
      chain: certificate.chain,
      lease: certificate.admissionLease,
      keepaliveMs: KEEPALIVE_MS,
    })) as number;
    const outcome = await this.#event<
      Extract<WorkerToPage, { type: "docked" | "dock-ended" }>
    >(
      (m) =>
        onDock(m, dock) && (m.type === "docked" || m.type === "dock-ended"),
      since,
    );
    if (outcome.type === "dock-ended") {
      this.#ended(outcome);
      throw new Error(`the dock ended: ${outcome.reason}`);
    }
    if (closing.aborted || previous !== this.#current) {
      this.#closeDock(dock);
      throw new Error("the credentials for the dock expired or changed");
    }
    if (held !== undefined && previous !== undefined) {
      // Only the predecessor is protected at their common deadline.
      // It stays open for new streams until then. The empty successor
      // has served its purpose as soon as its welcome arrives.
      this.#closeDock(dock);
      return previous;
    }
    const state: Docked = {
      dock,
      trust: verified,
      certificate,
      streams: 0,
      serviceLaneProfile: outcome.serviceLaneProfile,
    };
    this.#docks.set(dock, state);
    this.#current = state;
    this.#refused = false;
    if (previous !== undefined) {
      this.#connections.clear();
      this.#ready = {
        canCreate: Promise.resolve(),
        docked: Promise.resolve(state),
      };
      this.#retire(previous);
    }
    const ending = (m: WorkerToPage): void => {
      if (m.type !== "dock-ended" || m.dock !== dock) return;
      this.#listeners.delete(ending);
      this.#docks.delete(dock);
      if (this.#current === state) {
        // The edge can end a dock with its certificate before the timer runs.
        if (Date.now() < certificate.notAfterMs) this.#retire(state);
        else this.#tend(state);
      }
      this.#ended(m);
    };
    this.#listeners.add(ending);
    // Sessions may have gone unrenewed while no dock could be reached.
    if (previous === undefined) void this.#renew();
    const life = certificate.notAfterMs - received;
    this.#schedule(state, received + life * (0.45 + Math.random() / 10));
    return state;
  }

  /**
   * Forgets a dock that ended, its lanes and its Computer connections, and
   * ends their streams as broken: the Worker no longer holds any of them.
   * A `shell` or `exec` session among them is reattached. The next session,
   * and a reattach, docks again no earlier than the edge asked.
   */
  #ended(m: Extract<WorkerToPage, { type: "dock-ended" }>): void {
    if (m.retryAfterMs !== undefined) {
      this.#notBeforeMs = Date.now() + m.retryAfterMs;
    }
    for (const key of this.#lanes.keys()) {
      if (key.startsWith(`${String(m.dock)} `)) this.#lanes.delete(key);
    }
  }

  #remember(computer: string, endpoint: ComputerSessionEndpoint): void {
    this.#known.set(computer, endpoint);
    this.#o.placements?.save(computer, JSON.stringify(endpoint));
  }

  #recall(computer: string): ComputerSessionEndpoint | undefined {
    const text = this.#o.placements?.load(computer);
    if (text === undefined) return undefined;
    try {
      const value = JSON.parse(text) as ComputerSessionEndpoint;
      return typeof value.placement.hostPod === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  }

  #track(computer: string, session: string): void {
    let set = this.#sessions.get(computer);
    if (set === undefined) {
      set = new Set();
      this.#sessions.set(computer, set);
    }
    set.add(session);
  }

  /**
   * Renews every session the page holds, and again each minute. A session
   * the platform does not know or holds as final is never renewed again; its
   * stream is left to the endpoint, which ends it when its permit runs out,
   * so output still on the way, such as a command's exit and save result, is
   * not cut off. After a renewal that failed for any other reason the next
   * follows within seconds, after a pause whose bound starts at `pause` and
   * doubles up to {@link NEEDED_PAUSE_MAX_MS}, so a permit outlasts a
   * network that was away. A session being reattached is renewed as any
   * other, and its reattach is given up once the platform no longer holds it.
   */
  async #renew(pause = FIRST_PAUSE_MS): Promise<void> {
    const closing = this.#closing.signal;
    const again = (wait: number, next?: number): void => {
      if (closing.aborted) return;
      clearTimeout(this.#renewer);
      this.#renewer = setTimeout(() => {
        void this.#renew(next);
      }, wait);
    };
    // A renewal that is never answered holds up no later one.
    again(RENEW_EVERY_MS);
    let wait = RENEW_EVERY_MS;
    let next: number | undefined;
    await Promise.all(
      Array.from(this.#sessions, async ([computer, sessions]) => {
        if (sessions.size === 0) return;
        await this.#o.api.renewSessions(computer, [...sessions], (id) => {
          sessions.delete(id);
          this.#reattaching.get(`${computer} ${id}`)?.();
        });
      }),
    ).catch((error: unknown) => {
      wait = reattachPause(pause, error);
      next = Math.min(2 * pause, NEEDED_PAUSE_MAX_MS);
    });
    // Set from an answer, not from the timer before it: a browser holds a
    // hidden page's chain of timers back to one a minute.
    again(wait, next);
  }

  /**
   * Connections to the same machine share a lane until it drains or ends.
   * Each lane belongs to the dock that opened it.
   */
  #lane(state: Docked, node: string): Promise<Lane> {
    const { dock, trust } = state;
    if (!this.#admits(state))
      return Promise.reject(new Error("the dock ended"));
    const principal = `spiffe://${trust.zone}.zone.${this.#o.network}/node/${node}/data-dock`;
    // Lanes are the dock's: keyed by it, so a later dock opens its own.
    const key = `${String(dock)} ${principal}`;
    let lane = this.#lanes.get(key);
    if (lane === undefined) {
      lane = (async () => {
        const since = this.#seq;
        const handle = (await this.#request({
          type: "open-lane",
          dock,
          principal,
        })) as number;
        // The lane ends with its dock, which the Worker reports only once.
        const outcome = await this.#event<
          Extract<
            WorkerToPage,
            { type: "lane-ready" | "lane-ended" | "dock-ended" }
          >
        >(
          (m) =>
            onDock(m, dock) &&
            (((m.type === "lane-ready" || m.type === "lane-ended") &&
              m.lane === handle) ||
              m.type === "dock-ended"),
          since,
        );
        if (outcome.type !== "lane-ready") {
          throw new Error(
            `the lane to the Computer's machine ended: ${outcome.reason}`,
          );
        }
        // A lane that ends after becoming ready is forgotten, so the next
        // connection to the lane's machine opens another lane. The Worker
        // ends the Computer connections on a lane when the lane ends.
        const gone = (m: WorkerToPage): boolean =>
          onDock(m, dock) &&
          (m.type === "dock-ended" ||
            (m.type === "lane-ended" && m.lane === handle));
        const forget = (): void => {
          this.#listeners.delete(watch);
          if (this.#lanes.get(key) === lane) this.#lanes.delete(key);
        };
        const watch = (m: WorkerToPage): void => {
          if (gone(m)) forget();
        };
        this.#listeners.add(watch);
        if (this.#log.some((e) => e.seq > since && gone(e.message))) forget();
        return { handle, forget };
      })();
      this.#lanes.set(key, lane);
      lane.catch(() => this.#lanes.delete(key));
    }
    return lane;
  }

  #connection(
    computer: string,
    target: ConnectionTarget,
    at: ComputerSessionEndpoint,
    fresh = false,
  ): Promise<Connection> {
    const key = connectionKey(computer, target);
    const current = this.#connections.get(key);
    if (current !== undefined && !fresh) return current;
    const opened = (async () => {
      const closing = this.#closing.signal;
      const state = await this.#startup().docked;
      // What fails once the dock admits no more work was never carried.
      // The edge refuses work on a protected dock from its own clock's end
      // of the certificate, which can come before this one's.
      const failed = (error: unknown): never => {
        if (closing.aborted || (this.#admits(state) && !state.protected))
          throw error;
        this.#retire(state);
        throw new DockEnded("the dock ended", { cause: error });
      };
      const {
        dock,
        trust,
        certificate: { chain },
      } = state;
      const node = at.placement.node;
      const openOn = async (lane: number): Promise<number> => {
        if (!this.#admits(state)) throw new Error("the dock ended");
        return (await this.#request({
          type: "open-computer",
          dock,
          lane,
          hostPod: at.placement.hostPod,
          sequence: String(at.placement.sequence),
          epoch: String(at.epoch),
          roots: trust.podRoots,
          chain,
          trustDomain: `${trust.zone}.zone.${this.#o.network}`,
          account: this.#account,
          computer,
          minEpoch: String(at.epoch),
          target,
        })) as number;
      };
      type Outcome = Extract<
        WorkerToPage,
        { type: "computer-established" | "computer-ended" | "dock-ended" }
      >;
      const outcome = (handle: number, since: number): Promise<Outcome> =>
        this.#event(
          (m) =>
            onDock(m, dock) &&
            (((m.type === "computer-established" ||
              m.type === "computer-ended") &&
              m.computer === handle) ||
              m.type === "dock-ended"),
          since,
        );
      const lane = await this.#lane(state, node).catch(failed);
      const since = this.#seq;
      const handle = await openOn(lane.handle).catch(failed);
      const streams = new Map<number, SessionStream>();
      const result = (m: Outcome): number => {
        if (
          m.type === "computer-ended" &&
          m.refusal === DATA_DOCK_ENDPOINT_UNAVAILABLE
        ) {
          throw new ComputerEndpointUnavailableError();
        }
        if (m.type !== "computer-established") {
          throw new Error(`the Computer connection ended: ${m.reason}`);
        }
        return (connection.epoch = Number(m.epoch));
      };
      // A draining lane still serves its open connections. Only the
      // refused connection moves, before it carries any command.
      const redial = async (): Promise<number> => {
        lane.forget();
        // A dock or connector that ended in the same turn as the reset opens
        // no lane. An attempt given up meanwhile closes what it opened.
        const next = await this.#lane(state, node);
        const from = this.#seq;
        const again = await openOn(next.handle);
        if (connection.closed) {
          this.#closeComputer(dock, again);
          throw new Error("the Computer connection was closed");
        }
        connection.handle = again;
        const second = await outcome(again, from);
        if (drained(second)) next.forget();
        return result(second);
      };
      const established = outcome(handle, since)
        .then((m) => (drained(m) ? redial() : result(m)))
        .catch(failed);
      const forget = (): void => {
        connection.closed = true;
        this.#listeners.delete(listener);
        if (this.#connections.get(key) === opened) {
          this.#connections.delete(key);
        }
      };
      // A failed preparation must leave the next open free to connect.
      established.catch(forget);
      // A handle is unique only within its dock.
      const listener = (m: WorkerToPage): void => {
        if (!onDock(m, dock)) return;
        const current = connection.handle;
        if (m.type === "data" && m.computer === current) {
          streams.get(m.stream)?.receive(m.bytes);
        } else if (m.type === "stream-ended" && m.computer === current) {
          streams.get(m.stream)?.ended(m.broken, closing.aborted);
          if (streams.delete(m.stream)) this.#released(state);
        } else if (
          m.type === "dock-ended" ||
          (m.type === "computer-ended" &&
            m.computer === current &&
            !(current === handle && drained(m)))
        ) {
          forget();
          for (const s of streams.values()) s.ended(true, closing.aborted);
          this.#released(state, streams.size);
          streams.clear();
        }
      };
      const connection: Connection = {
        handle,
        dock,
        node,
        established,
        streams,
        listener,
        epoch: 0,
        closed: false,
      };
      this.#listeners.add(listener);
      return connection;
    })();
    this.#connections.set(key, opened);
    opened.catch(() => {
      if (this.#connections.get(key) === opened) this.#connections.delete(key);
    });
    return opened;
  }

  /**
   * Opens a stream on `connection` and sends `open` on it, for the session
   * `created` answers. The stream may be sent once more, where the create's
   * answer places the session's grant.
   */
  async #stream(
    computer: string,
    target: ConnectionTarget,
    connection: Connection,
    requestID: string,
    open: StreamOpen,
    created: Promise<ServedSession>,
  ): Promise<SessionStream> {
    const path = await this.#openPath(connection);
    const session = new SessionStream(
      requestID,
      open.mode,
      endsWithSave(open),
      path,
      () => {
        this.#sessions.get(computer)?.delete(session.id ?? "");
      },
      (id) => {
        // A cancel that fails leaves the session to its attach
        // deadline; the stream's error is what the caller acts on.
        this.#sessions.get(computer)?.delete(id);
        void this.#o.api.cancelSession(computer, id).catch(() => undefined);
      },
    );
    session.movable(connection.epoch, (endpoint, signal) =>
      this.#resend(
        computer,
        target,
        connection,
        endpoint,
        requestID,
        open,
        session,
        created,
        signal,
      ),
    );
    if (open.mode === "shell" || open.mode === "exec") {
      const grant: ReattachGrant = { answered: undefined, at: 0 };
      session.reattachable(
        open.tty === true,
        (cursor, signal) =>
          this.#reattach(
            computer,
            target,
            open,
            session,
            grant,
            cursor,
            signal,
          ),
        (lapsed) => {
          const key = `${computer} ${session.id ?? ""}`;
          this.#reattaching.set(key, lapsed);
          return () => {
            if (this.#reattaching.get(key) === lapsed) {
              this.#reattaching.delete(key);
            }
          };
        },
        () => this.#endLostInput(computer, target, session.id ?? ""),
      );
    }
    connection.streams.set(path.stream, session);
    path.send(encodeFrame({ type: "open", ...openFrame(requestID, open) }));
    return session;
  }

  /**
   * Reattaches `session`, whose stream was lost, from `cursor`, the bytes
   * of output it has delivered: a grant for the same session is created on
   * the dock the connector holds, or on a new one when that dock ended, and
   * is tried again for {@link REATTACH_CREATE_EVERY_MS} before another is
   * created; a stream on a connection to where the grant is installed opens
   * the session in mode `reattach` from `cursor`; and the session continues
   * on that stream once the endpoint answers it `opened`. A grant that
   * served a reattach is not used again. The grant names
   * the session and starts no process, so a command never runs twice.
   *
   * Rejects with a {@link ReattachRefusal} when the endpoint answers the
   * stream with an error frame, and with the failure of the step that
   * failed otherwise; a grant whose create failed, or that the endpoint no
   * longer holds, is created anew by the next call. `signal` aborts it.
   */
  async #reattach(
    computer: string,
    target: ConnectionTarget,
    open: StreamOpen,
    session: SessionStream,
    grant: ReattachGrant,
    cursor: number,
    signal: AbortSignal,
  ): Promise<void> {
    const id = session.id;
    if (id === undefined || !isComputerSessionId(id)) {
      throw new Error("the session has no ID to reattach");
    }
    const halt = AbortSignal.any([signal, this.#closing.signal]);
    if (
      grant.answered === undefined ||
      Date.now() - grant.at > REATTACH_CREATE_EVERY_MS
    ) {
      const requestID = crypto.randomUUID();
      const request = this.#createFor(requestID, {
        mode: "reattach",
        session: id,
      });
      const { ready } = await abortable(this.#admission(), halt);
      const created = this.#o.api.createSession(
        computer,
        request,
        () => !halt.aborted,
      );
      const answered = (async (): Promise<GrantAnswer> => {
        try {
          const [, first] = await Promise.all([ready, created]);
          const bound = unbound(first)
            ? await this.#bound(computer, first)
            : first;
          const endpoint = sessionEndpoint(bound);
          this.#remember(computer, endpoint);
          return { requestID, endpoint };
        } catch (cause) {
          throw new CreateFailure(cause);
        }
      })();
      answered.catch(() => undefined);
      grant.answered = answered;
      grant.at = Date.now();
    }
    const answered = grant.answered;
    try {
      const { requestID, endpoint } = await abortable(answered, halt);
      const limit = { at: 0 };
      const held = this.#reserve();
      try {
        const connection = await abortable(
          this.#establish(
            computer,
            target,
            endpoint,
            answered.then((a) => a.endpoint),
            limit,
          ),
          halt,
        );
        const path = await abortable(this.#openPath(connection, halt), halt);
        connection.streams.set(path.stream, session);
        await session.resumeOn(
          path,
          encodeFrame({
            type: "open",
            ...reattachFrame(requestID, open, id, cursor),
          }),
          limit.at,
          halt,
        );
      } finally {
        this.#released(held);
      }
      // A grant serves one reattach: the next loss creates another, so no
      // request ID is sent twice.
      if (grant.answered === answered) grant.answered = undefined;
    } catch (error) {
      if (
        error instanceof CreateFailure ||
        (error instanceof ReattachRefusal && error.code === "not_granted")
      ) {
        if (grant.answered === answered) grant.answered = undefined;
      }
      // The connector was closed: nothing is reattached after that.
      if (halt.aborted && !signal.aborted) throw new ConnectorClosed();
      throw asCause(error);
    }
  }

  /**
   * Ends the process of the session `id` over an attachment made solely to
   * end it, as the reference contract does once a session's input may have
   * been lost: a grant for the same session in mode `reattach`, one stream
   * that asks for no feature and sends no input, its `end` once the
   * endpoint answers `opened`, and the stream finished. The attachment is
   * never renewed. Any failure leaves the process to end when the
   * session's lease lapses.
   */
  async #endLostInput(
    computer: string,
    target: ConnectionTarget,
    id: string,
  ): Promise<void> {
    if (!isComputerSessionId(id)) return;
    const closing = this.#closing.signal;
    const requestID = crypto.randomUUID();
    const request = this.#createFor(requestID, {
      mode: "reattach",
      session: id,
    });
    const { ready } = await this.#admission();
    const created = this.#o.api.createSession(
      computer,
      request,
      () => !closing.aborted,
    );
    const [, first] = await abortable(Promise.all([ready, created]), closing);
    const endpoint = sessionEndpoint(
      unbound(first) ? await this.#bound(computer, first) : first,
    );
    const limit = { at: 0 };
    const held = this.#reserve();
    try {
      const connection = await this.#establish(
        computer,
        target,
        endpoint,
        Promise.resolve(endpoint),
        limit,
      );
      const path = await this.#openPath(connection);
      const ender = new SessionStream(
        requestID,
        "reattach",
        false,
        path,
        () => undefined,
        () => undefined,
      );
      connection.streams.set(path.stream, ender);
      path.send(
        encodeFrame({
          type: "open",
          requestID,
          mode: "reattach",
          tty: false,
          session: id,
          cursor: 0,
          features: [],
        }),
      );
      const waited = new AbortController();
      try {
        const answer = await abortable(
          Promise.race([
            ender.answer(),
            delay(
              Math.max(0, limit.at - Date.now()),
              AbortSignal.any([closing, waited.signal]),
            ).then(
              () => undefined,
              () => undefined,
            ),
          ]),
          closing,
        );
        if (answer?.type === "opened" && answer.session === id) {
          path.send(encodeFrame({ type: "end" }));
        }
      } finally {
        waited.abort();
        ender.close();
      }
    } finally {
      this.#released(held);
    }
  }

  /** Opens a stream on `connection`. */
  async #replacePath(
    connection: Connection,
    requestID: string,
    open: StreamOpen,
    session: SessionStream,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const path = await this.#openPath(connection, signal);
    connection.streams.set(path.stream, session);
    path.send(encodeFrame({ type: "open", ...openFrame(requestID, open) }));
    session.adopt(path);
  }

  async #openPath(
    connection: Connection,
    signal?: AbortSignal,
  ): Promise<StreamPath & { readonly stream: number }> {
    const { dock } = connection;
    const state = this.#docks.get(dock);
    if (state === undefined) {
      connection.closed = true;
      throw new Error("the dock ended");
    }
    signal?.throwIfAborted();
    state.streams++;
    let stream: number;
    try {
      stream = (await this.#request({
        type: "open-stream",
        dock,
        computer: connection.handle,
      })) as number;
      if (signal?.aborted === true || connection.closed) {
        this.#tell({
          type: "abort",
          dock,
          computer: connection.handle,
          stream,
        });
        signal?.throwIfAborted();
        throw new Error("the Computer connection was closed");
      }
    } catch (error) {
      this.#released(state);
      throw error;
    }
    return {
      stream,
      send: (bytes) => {
        this.#tell(
          { type: "write", dock, computer: connection.handle, stream, bytes },
          [bytes.buffer],
        );
      },
      finish: () => {
        this.#tell({
          type: "finish",
          dock,
          computer: connection.handle,
          stream,
        });
      },
      detach: () => {
        if (connection.streams.delete(stream)) this.#released(state);
      },
    };
  }

  #request(request: Request, transfer: Transferable[] = []): Promise<unknown> {
    const ref = this.#ref++;
    return new Promise((resolve, reject) => {
      this.#pending.set(ref, { resolve, reject });
      this.#o.worker.postMessage({ ...request, ref }, transfer);
    });
  }

  /** Sends `request` with no interest in its answer. */
  #tell(request: Request, transfer?: Transferable[]): void {
    void this.#request(request, transfer).catch(() => undefined);
  }

  /** The first event after `since` that `match` accepts. */
  #event<T extends WorkerToPage>(
    match: (m: WorkerToPage) => boolean,
    since: number = this.#seq,
  ): Promise<T> {
    const seen = this.#log.find((e) => e.seq > since && match(e.message));
    if (seen !== undefined) return Promise.resolve(seen.message as T);
    return new Promise((resolve) => {
      const listener = (m: WorkerToPage): void => {
        if (!match(m)) return;
        this.#listeners.delete(listener);
        resolve(m as T);
      };
      this.#listeners.add(listener);
    });
  }
}

/**
 * Whether the platform holds `session` pending and not yet bound to the
 * Activation that will serve it: it names no endpoint.
 */
function unbound(session: ServedSession): boolean {
  return (
    session.status.phase === "pending" && session.status.endpoint === undefined
  );
}

/**
 * The instant `timestamp` names, in milliseconds since the epoch, or
 * `undefined` for the zero instant or a timestamp that names none.
 */
function instant(timestamp: string): number | undefined {
  if (isZeroInstant(timestamp)) return undefined;
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * When the reads of an unbound session first read at `started` stop:
 * {@link READY_BY_GRACE_MS} after `readyBy`, the latest `readyBy` the
 * platform stated for it, and never before {@link BIND_WAIT_MS} has
 * passed, which is also the bound when the platform stated none.
 */
function boundBy(readyBy: number | undefined, started: number): number {
  const least = started + BIND_WAIT_MS;
  return readyBy === undefined
    ? least
    : Math.max(least, readyBy + READY_BY_GRACE_MS);
}

/**
 * The event service as the verified session trust names it, or
 * `undefined` when the trust names none: the connector then does not
 * listen.
 */
function eventService(trust: SessionTrust): EventService | undefined {
  const events = trust.computerEvents;
  return events === undefined
    ? undefined
    : { principal: events.serverId, roots: events.serverRoots };
}

/** `ms` as an RFC 3339 UTC timestamp to the second, as the reference contract writes one. */
function rfc3339Seconds(ms: number): string {
  return new Date(Math.floor(ms / 1_000) * 1_000)
    .toISOString()
    .replace(".000Z", "Z");
}

/**
 * A session's create that failed, or answered the session ended, while its
 * connection was being established: the open ends with `cause`, the
 * create's own failure.
 */
/**
 * A session's reattach grant, kept between the attempts of one reattach:
 * the create's answer and when it was sent, in milliseconds since the epoch.
 */
interface ReattachGrant {
  answered: Promise<GrantAnswer> | undefined;
  at: number;
}

/** Where a reattach grant is installed, and the request ID it admits. */
interface GrantAnswer {
  readonly requestID: string;
  readonly endpoint: ComputerSessionEndpoint;
}

/**
 * The open frame of a stream that reattaches the session `session`, opened
 * with `open`, from `cursor`: the bytes of output already delivered. It asks
 * for the features the session's own open asked for, and no wait for the
 * machine: the session's process has started.
 */
function reattachFrame(
  requestID: string,
  open: StreamOpen,
  session: string,
  cursor: number,
): OpenFrame {
  return {
    requestID,
    mode: "reattach",
    tty: false,
    session,
    cursor,
    features: featuresFor(open),
  };
}

/**
 * The error frame an endpoint answered a reattach's stream with, by its
 * code. The code is the contract; its message is not kept.
 */
class ReattachRefusal extends Error {
  readonly code: string;
  constructor(code: string) {
    super("the endpoint refused the session's reattach");
    this.name = "ReattachRefusal";
    this.code = code;
  }
}

/** A reattach stopped by the connector's close. */
class ConnectorClosed extends Error {
  constructor() {
    super("the connector was closed");
    this.name = "ConnectorClosed";
  }
}

/** `error`, or the failure it carries as a {@link CreateFailure}. */
function asCause(error: unknown): unknown {
  while (error instanceof CreateFailure) error = error.cause;
  return error;
}

/**
 * Whether a failed reattach cannot succeed by trying again: the endpoint
 * refused it with an error frame other than `not_granted`, which a new
 * grant answers; the session ended; the platform refused the grant other
 * than in passing; or the session trust or a frame failed its check. Any
 * other failure, as a lost dock or connection, is tried again, and so is a
 * machine that does not answer: the session can still live there.
 */
function reattachFinal(error: unknown): boolean {
  if (error instanceof ConnectorClosed) return true;
  if (machineAway(error)) return false;
  if (error instanceof ReattachRefusal) return error.code !== "not_granted";
  if (error instanceof ApiError) {
    return !(error.status === 408 || passing(error));
  }
  return (
    error instanceof ComputerSessionEndedError ||
    error instanceof SessionTrustError ||
    error instanceof FrameError
  );
}

/**
 * Whether a grant was refused, or ended, because the machine that runs the
 * Computer does not answer.
 */
function machineAway(error: unknown): boolean {
  return (
    (error instanceof ApiError && error.code === "COMPUTER_UNREACHABLE") ||
    (error instanceof ComputerSessionEndedError &&
      error.reason === "COMPUTER_UNREACHABLE")
  );
}

function retryAfter(error: unknown): number {
  return error instanceof ApiError ? (error.retryAfterMs ?? 0) : 0;
}

/**
 * The pause before the next attempt, in milliseconds: drawn from the upper
 * half of `bound`, and raised to the pause the platform asked for with
 * `error`, at most {@link REATTACH_ASKED_MAX_MS}.
 */
function reattachPause(bound: number, error: unknown): number {
  const drawn = bound / 2 + Math.random() * (bound / 2);
  const asked = retryAfter(error);
  return asked > drawn ? Math.min(asked, REATTACH_ASKED_MAX_MS) : drawn;
}

/**
 * A dock, or its certificate, ended before a Computer connection was made on
 * it.
 */
class DockEnded extends Error {}

class CreateFailure extends Error {
  constructor(cause: unknown) {
    super("the session's create failed", { cause });
    this.name = "CreateFailure";
  }
}

/**
 * Whether a read failed only in passing, so the same read may succeed: no
 * answer arrived, the request timed out, or the platform answered HTTP 429
 * or a server error.
 */
function passing(error: unknown): boolean {
  if (error instanceof TransportError) {
    return error.code === "network_error" || error.code === "timeout";
  }
  return (
    error instanceof ApiError && (error.status === 429 || error.status >= 500)
  );
}

/** Whether the Worker's event `m` is about the dock `dock`. */
function onDock(m: WorkerToPage, dock: number): boolean {
  return "dock" in m && m.dock === dock;
}

function sessionEndpoint(session: ServedSession): ComputerSessionEndpoint {
  const endpoint = session.status.endpoint;
  if (endpoint === undefined) {
    const phase = session.status.phase;
    if (isEndedPhase(phase)) {
      throw new ComputerSessionEndedError({
        session: session.id,
        phase,
        ...(session.status.reason === undefined
          ? {}
          : { reason: session.status.reason }),
      });
    }
    throw new Error("the session was created without its endpoint");
  }
  return endpoint;
}

function sameEndpoint(
  a: ComputerSessionEndpoint,
  b: ComputerSessionEndpoint,
): boolean {
  return (
    a.epoch === b.epoch &&
    a.placement.node === b.placement.node &&
    a.placement.hostPod === b.placement.hostPod &&
    a.placement.sequence === b.placement.sequence
  );
}

/**
 * A session that ended before it opened: its create answered it in a final
 * phase (`ended`, `failed`, or `cancelled`) without the endpoint its stream
 * opens on, so no endpoint served the session and nothing ran. A session whose
 * Computer was put to sleep before it started is answered `cancelled`. `phase`
 * and `reason` are what a caller branches on; the message is for people. The
 * open rejects with it when it waited for the create's answer, and a stream
 * already sent fails with it the moment the answer arrives.
 */
export class ComputerSessionEndedError extends Error {
  /** The session's ID, as answered by the create. */
  readonly session: ComputerSessionId;
  /** The final phase the session is in: `ended`, `failed` or `cancelled`. */
  readonly phase: EndedPhase;
  /**
   * The session's reason code, such as `ATTACH_TIMEOUT` or `WAKE_TIMEOUT`,
   * as the platform sent it; `undefined` when the session states none.
   */
  declare readonly reason?: string;

  /**
   * The message names the session when its ID is canonical, the phase when
   * it is final, and the reason when this SDK names it; no other text the
   * platform sent is echoed.
   *
   * @param options the session's ID, final phase and reason, as the create
   *   answered them
   */
  constructor(options: {
    readonly session: ComputerSessionId;
    readonly phase: EndedPhase;
    readonly reason?: string;
  }) {
    super(endedMessage(options));
    this.name = "ComputerSessionEndedError";
    this.session = options.session;
    this.phase = options.phase;
    if (options.reason !== undefined) this.reason = options.reason;
  }
}

/**
 * The data dock's refusal of a stream whose endpoint did not answer within
 * the host's wait, though the host reached the Computer
 * (`endpoint-unavailable`).
 */
const DATA_DOCK_ENDPOINT_UNAVAILABLE = 4;

/** The reset code for a lane that accepts no more streams. */
const LANE_CODE_DRAINING = 0x20;

/**
 * Whether `m` ends a Computer connection whose lane stream a draining lane
 * refused before the data dock answered it.
 */
function drained(m: WorkerToPage): boolean {
  return m.type === "computer-ended" && m.reset === LANE_CODE_DRAINING;
}

/**
 * An open whose Computer started but whose endpoint never answered: the
 * host that runs the Computer reached it and answered that the endpoint
 * did not take the connection within its wait, as when the Computer's
 * machine runs and nothing in it serves the endpoint, so no shell, command
 * or System Console can open there. It is raised only for that answer,
 * before the connection is made: never for a connection that was made and
 * then lost, nor for an endpoint whose certificate is refused. A session in
 * a final phase by then ends the open with a
 * {@link ComputerSessionEndedError} instead. The System Console of a Full
 * VM Computer shows why its system did not come up.
 */
export class ComputerEndpointUnavailableError extends Error {
  /** Builds the error; its message is a fixed sentence. */
  constructor() {
    super("the Computer's endpoint did not answer");
    this.name = "ComputerEndpointUnavailableError";
  }
}

/**
 * An open of a desktop on a Computer that has none: its image holds no
 * desktop, or the desktop's X server was removed from the Computer. The
 * same open cannot succeed until the Computer changes. It is never raised
 * for a desktop that is there and does not start. It is a class of its own
 * so that a client can tell a Computer with no desktop from every other
 * refusal without reading a message.
 */
export class ComputerNoDesktopError extends Error {
  /** Builds the error; its message is a fixed sentence. */
  constructor() {
    super("the Computer has no desktop");
    this.name = "ComputerNoDesktopError";
  }
}

/**
 * A look at the desktop of a Computer whose desktop does not run: nobody has
 * opened it since the Computer started, or the Computer has none. Nothing
 * was started. {@link ComputerConnector.openDesktop} starts a desktop that is
 * there. It is a class of its own so that a client can tell it from every
 * other refusal without reading a message.
 */
export class ComputerDesktopNotRunningError extends Error {
  /** Builds the error; its message is a fixed sentence. */
  constructor() {
    super("the Computer's desktop does not run");
    this.name = "ComputerDesktopNotRunningError";
  }
}

/**
 * An open that asked to wait until the Computer's machine is ready
 * ({@link SessionOpen.waitUntilReady}) on a Computer whose session agent
 * is older than that option: the agent refused the open as `unsupported`,
 * and nothing ran. The open is not sent again without the wait. Putting
 * the Computer to sleep and waking it brings a current agent. It is a class
 * of its own so that a client can tell it from every other refusal without
 * reading a message.
 */
export class ComputerWaitUntilReadyUnsupportedError extends Error {
  /** Builds the error; its message is a fixed sentence. */
  constructor() {
    super(
      "the Computer's session agent cannot wait until the machine is ready: put the Computer to sleep and wake it to bring a current agent",
    );
    this.name = "ComputerWaitUntilReadyUnsupportedError";
  }
}

/** The final phases a session ends in. */
type EndedPhase = "ended" | "failed" | "cancelled";

/** Whether `phase` is a final phase. */
function isEndedPhase(phase: string): phase is EndedPhase {
  return isComputerSessionPhaseTerminal(phase);
}

function endedMessage(options: {
  readonly session: string;
  readonly phase: string;
  readonly reason?: string;
}): string {
  const session = isComputerSessionId(options.session)
    ? `the Computer session ${options.session}`
    : "the Computer session";
  const phase = isEndedPhase(options.phase)
    ? options.phase
    : "in a final phase";
  const reason = options.reason ?? "";
  if (reason !== "" && knownReason(reason)) {
    return `${session} ended before it opened: ${phase} (${reason})`;
  }
  return `${session} ended before it opened: ${phase}`;
}

function knownReason(reason: string): boolean {
  try {
    validateComputerSessionReason(reason);
    return true;
  } catch {
    return false;
  }
}

/**
 * What a session's output carries: the endpoint's frames, as read, then
 * `broken` when the stream was lost and the session was not reattached.
 * `inputLost` is set on it when the session has no terminal and its stream
 * was lost after it carried standard input: some of that input may not
 * have reached the process, so the session was not reattached.
 *
 * When a shell or exec session reattaches after a disconnect, output
 * resumes after the last byte delivered. If the endpoint discarded some
 * of the output during the interruption, an `opened` frame with `dropped`
 * set precedes the remaining output. The gap runs from the last byte
 * delivered to the frame's `cursor`.
 */
export type SessionOutput =
  EndpointFrame | { readonly type: "broken"; readonly inputLost?: true };

/** One session on a Computer connection. */
export interface ComputerSessionStream {
  /** The request ID the session's grant and stream name. */
  readonly requestId: string;
  /**
   * The endpoint's frames, in order; it closes after the stream ends. A
   * `shell` or `exec` stream that is lost is reattached first, as
   * {@link SessionOutput} describes.
   */
  readonly output: ReadableStream<SessionOutput>;
  /** The session's ID, once its create has answered. */
  readonly id: string | undefined;
  /**
   * Sends input to the process, in order. While a terminal's session is
   * reattached, what is written waits, up to 1 MiB, and is sent once it
   * is; past that the session ends as `broken`. Input written while a
   * session without a terminal is reattached is not sent, and ends it as
   * `broken` with `inputLost`.
   *
   * @param data the bytes to send to its standard input
   */
  write(data: Uint8Array): void;
  /**
   * Sets the terminal's size, 1 to 10000 cells each way.
   *
   * @param size the terminal's size in character cells
   * @throws TypeError `size` is outside those bounds; nothing is sent
   */
  resize(size: TerminalSize): void;
  /** Ends the input; the process sees end of file. */
  closeInput(): void;
  /**
   * Ends the session on purpose. A `shell` or `exec` that has not exited
   * is sent `end`, which ends its process; closed while it is reattached,
   * its process runs on until its lease lapses.
   */
  close(): void;
}

/**
 * The error codes an endpoint answers an open with only before it asks the
 * machine the Computer runs on to start the session: a session whose stream opens with one of them
 * has not started. Only a pending grant may take one more stream.
 * `machine_not_ready` answers only an open that asked for
 * `wait-until-ready`, once the endpoint's hold has passed.
 */
const UNSTARTED_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "unsupported",
  "busy",
  "not_granted",
  "machine_not_ready",
]);

/** A create already answered without an endpoint. The same read that
 * places its grant can supply one fresh stream on its original connection. */
interface PendingOpen {
  readonly closing: AbortSignal;
  readonly stop: AbortController;
  readonly reopen: () => Promise<void>;
}

class SessionStream implements ComputerSessionStream {
  #pending: PendingOpen | undefined;
  #refuse: (() => boolean) | undefined;
  /** The request ID the session's grant and stream name. */
  readonly requestId: string;
  /** The endpoint's frames, in order; it closes after the stream ends. */
  readonly output: ReadableStream<SessionOutput>;
  /** The mode the stream's open names, which its `opened` must answer. */
  readonly #mode: SessionMode;
  // The session's last frame is its save result, after its exit.
  readonly #endsWithSave: boolean;
  #id: string | undefined;
  // The stream the session runs on.
  #path: StreamPath;
  readonly #forget: () => void;
  readonly #abandon: (id: string) => void;
  #reader: FrameReader;
  // A raw stream's `opened` has been read: every byte after it is raw, read
  // as stdout and written as is.
  #raw = false;
  #controller!: ReadableStreamDefaultController<SessionOutput>;
  // The output is closed or errored.
  #done = false;
  // The Worker's stream is finished by the page or ended by the Worker.
  #released = false;
  // The page closed the session: it is no longer renewed.
  #closed = false;
  // A frame of the stream arrived.
  #answered = false;
  // The endpoint refused the open before the session started.
  #unstarted = false;
  // The unstarted session was cancelled.
  #abandoned = false;
  // Ends the stream when the endpoint has not answered its open in time.
  #answerTimer: ReturnType<typeof setTimeout> | undefined;
  // The open was given up on: nothing the endpoint sends reaches the output.
  #gaveUp = false;
  // Called once the open is answered, given up on, or the stream ends.
  #settled: ((opened: boolean) => void) | undefined;
  // The Activation epoch of the endpoint the stream was sent to.
  #served = 0;
  // Sends the stream again where the create's answer places the session's
  // grant; unset once the answer is in, the stream is answered, or it was
  // sent again.
  #resend:
    | ((
        endpoint: ComputerSessionEndpoint,
        signal: AbortSignal,
      ) => Promise<void>)
    | undefined;
  // The frames sent since the open while the stream may be sent again, as
  // copies, and their size; they follow the open on the stream sent again.
  #kept: Uint8Array[] | undefined = [];
  #keptBytes = 0;
  // The stream ended before its first frame and before the create's
  // answer, which decides; `true` when it broke.
  #lost: boolean | undefined;
  // Aborted when the stream being sent again is no longer wanted.
  #moving: AbortController | undefined;
  // The stream's first frame, once it arrived.
  #firstFrame: SessionOutput | undefined;
  // Resolves the wait of `answer`, while one is pending.
  #answerWaiter: ((frame: SessionOutput | undefined) => void) | undefined;
  // Reattaches the session from a cursor; set for a shell or an exec,
  // whose open asked for a session that survives the loss of its stream.
  #reattach:
    ((cursor: number, signal: AbortSignal) => Promise<void>) | undefined;
  // Tells the connector, while the session is being reattached, what to
  // call when the platform no longer holds the session; returns its undoing.
  #watchLapse: ((lapsed: () => void) => () => void) | undefined;
  // Ends the session's process over an attachment of its own, solely to
  // end it, once its input may have been lost.
  #endLost: (() => Promise<void>) | undefined;
  // The session has no terminal: a command may read its input to its end.
  #piped = false;
  // Standard input was sent to a session without a terminal.
  #stdinSent = false;
  // The input's end was sent.
  #inputClosed = false;
  // The session's last frame arrived: its exit, its save result after it
  // when the exec asked for one, or an error.
  #finished = false;
  // The bytes of stdout and stderr delivered, in the order the endpoint
  // sent them.
  #cursor = 0;
  // Bytes of output a reattached stream sends again that were delivered.
  #skip = 0;
  // Aborted when the session's reattach is no longer wanted; set while
  // the session is being reattached.
  #resuming: AbortController | undefined;
  // The frames written while the session is being reattached.
  #queued: Uint8Array[] = [];
  // Settles the reattach whose stream waits for its first frame.
  #resumeAnswer:
    | {
        readonly resolve: () => void;
        readonly reject: (error: unknown) => void;
      }
    | undefined;
  // The session's `exit` was read.
  #exited = false;
  // Whether the loss that started the reattach under way was reported
  // broken; the output ends so when the reattach fails.
  #lossBroken = true;
  // The bytes of the frames written while the session is reattached.
  #queuedBytes = 0;

  /**
   * `abandon` cancels the session by its ID, once, when the endpoint
   * refused its open before it started; it runs as soon as both the
   * refusal and the create's answer are in.
   */
  constructor(
    requestId: string,
    mode: SessionMode,
    endsWithSave: boolean,
    path: StreamPath,
    forget: () => void,
    abandon: (id: string) => void,
  ) {
    this.requestId = requestId;
    this.#mode = mode;
    this.#endsWithSave = endsWithSave;
    this.#reader = new FrameReader(
      mode === "system-console" ||
        mode === "desktop" ||
        mode === "desktop-view",
    );
    this.#path = path;
    this.#forget = forget;
    this.#abandon = abandon;
    this.output = new ReadableStream<SessionOutput>({
      start: (controller) => {
        this.#controller = controller;
      },
      // A reader that cancels ends the output: nothing more may reach it.
      // A session that survives the loss of its stream is given up on
      // purpose then, as close does, so its process is ended.
      cancel: () => {
        this.#done = true;
        if (this.#reattach !== undefined) this.close();
      },
    });
  }

  /** The session's ID, once its create has answered. */
  get id(): string | undefined {
    return this.#id;
  }

  /** Sends input: as stdin frames, or as is on a raw stream after `opened`. */
  write(data: Uint8Array): void {
    if (this.#raw) {
      if (data.length > 0) this.#send(data.slice());
      return;
    }
    if (this.#piped && data.length > 0) this.#stdinSent = true;
    for (const frame of stdinFrames(data)) this.#send(frame);
  }

  /** Sets the terminal's size. */
  resize(size: TerminalSize): void {
    validateTerminalSize(size);
    this.#send(encodeFrame({ type: "resize", size }));
  }

  /** Ends the input; the process sees end of file. */
  closeInput(): void {
    this.#inputClosed = true;
    this.#send(encodeFrame({ type: "close_input" }));
  }

  /**
   * Ends the session on purpose: a session that survives the loss of its
   * stream is sent `end` while its last frame has not arrived, its stream
   * is finished, unless it has ended, and the session is no longer renewed.
   * A stream that ended before its first frame, was being sent again, or is
   * being reattached ends its output.
   */
  close(): void {
    this.#refuse = undefined;
    this.#stopAnswerTimer();
    const resuming = this.#resuming !== undefined;
    this.#stopResume();
    if (
      this.#reattach !== undefined &&
      !this.#exited &&
      !this.#finished &&
      !this.#closed &&
      !this.#released &&
      this.#moving === undefined
    ) {
      this.#path.send(encodeFrame({ type: "end" }));
    }
    this.#closed = true;
    const lost = resuming
      ? this.#lossBroken
      : this.#moving !== undefined
        ? true
        : this.#lost;
    // A session that asked to survive its stream's loss and never opened,
    // whose stream ended before its first frame, is cancelled once its
    // create has answered: no stream is left to send it `end` on.
    if (this.#reattach !== undefined && this.#lost !== undefined) {
      this.#unstarted = true;
      this.#abandonUnstarted();
    }
    this.#stopMove();
    this.#release();
    this.#forget();
    if (lost !== undefined) this.#end(lost);
  }

  /** @internal Sends one encoded frame, unless the stream has ended. */
  sendFrame(frame: Uint8Array): void {
    if (!this.#released || this.#moving !== undefined) this.#send(frame);
  }

  /**
   * Sends one frame on the stream, and keeps a copy while the stream may
   * be sent again; while it is being sent again, the frame waits for it.
   * Frames past {@link MAX_RESEND_BYTES} are not kept, and the stream is
   * then not sent again.
   */
  #send(frame: Uint8Array): void {
    const resuming = this.#resuming;
    if (resuming !== undefined) {
      // A session without a terminal holds nothing while no stream carries
      // it: its input was marked sent, and its input's end is sent again
      // first on the stream that carries it next. A terminal's frames wait,
      // up to {@link MAX_RESEND_BYTES}, and past it the session ends.
      if (this.#piped) return;
      this.#queuedBytes += frame.byteLength;
      if (this.#queuedBytes > MAX_RESEND_BYTES) {
        this.#lossBroken = true;
        this.#giveUp(resuming);
        return;
      }
      this.#queued.push(frame.slice());
      return;
    }
    const kept = this.#kept;
    if (kept !== undefined) {
      this.#keptBytes += frame.byteLength;
      if (this.#keptBytes <= MAX_RESEND_BYTES) {
        kept.push(frame.slice());
      } else if (this.#moving === undefined) {
        this.#resend = undefined;
        this.#kept = undefined;
      } else {
        this.#stopMove();
        this.#end(true);
        return;
      }
    }
    if (this.#moving === undefined) this.#path.send(frame);
  }

  /** Finishes the Worker's stream once. */
  #release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#path.finish();
  }

  /**
   * @internal Lets the stream be sent once more: `served` is the Activation
   * epoch of the endpoint it was sent to, and `resend` sends it again where
   * the create's answer places the session's grant.
   */
  movable(
    served: number,
    resend: (
      endpoint: ComputerSessionEndpoint,
      signal: AbortSignal,
    ) => Promise<void>,
  ): void {
    this.#served = served;
    this.#resend = resend;
  }

  /**
   * @internal The create answered that the session's grant is installed at
   * `endpoint`. A stream with no frame yet, sent to an earlier Activation
   * than that, is sent again there; any other stream stays as it is, and
   * one that ended before its first frame ends.
   */
  answered(endpoint: ComputerSessionEndpoint): void {
    this.#pending = undefined;
    if (this.#closed || this.#abandoned) this.#forget();
    const resend = this.#resend;
    if (resend === undefined) return;
    this.#resend = undefined;
    if (
      !this.#answered &&
      !this.#done &&
      this.#served > 0 &&
      endpoint.epoch > this.#served
    ) {
      this.#move(resend, endpoint);
      return;
    }
    this.#kept = undefined;
    if (this.#lost !== undefined) this.#end(this.#lost);
  }

  /**
   * @internal The create's answer failed. A session that ended before it
   * opened fails with it, as does a stream that ended before its first
   * frame.
   */
  unanswered(error: unknown): void {
    this.#pending = undefined;
    const lost = this.#resend !== undefined && this.#lost !== undefined;
    this.#resend = undefined;
    this.#kept = undefined;
    if (error instanceof ComputerSessionEndedError || lost) this.fail(error);
  }

  /**
   * Leaves the stream for one sent again at `endpoint`. A failure to send
   * it there fails the output, and the session is no longer renewed.
   */
  #move(
    resend: (
      endpoint: ComputerSessionEndpoint,
      signal: AbortSignal,
    ) => Promise<void>,
    endpoint: ComputerSessionEndpoint,
  ): void {
    const moving = new AbortController();
    this.#moving = moving;
    this.#lost = undefined;
    this.#path.detach();
    this.#release();
    resend(endpoint, moving.signal).catch((error: unknown) => {
      if (moving.signal.aborted) return;
      this.#moving = undefined;
      this.#kept = undefined;
      this.#closed = true;
      this.#forget();
      this.fail(error);
    });
  }

  /**
   * @internal The stream was sent again on `path`, its open already sent:
   * the frames kept follow it, and the session continues on it.
   */
  adopt(path: StreamPath): void {
    const kept = this.#kept ?? [];
    this.#moving = undefined;
    this.#kept = undefined;
    this.#path = path;
    this.#released = false;
    for (const frame of kept) path.send(frame);
  }

  /** Stops a stream being sent again; it is never sent again after. */
  #stopMove(): void {
    this.#pending = undefined;
    this.#resend = undefined;
    this.#kept = undefined;
    const moving = this.#moving;
    this.#moving = undefined;
    moving?.abort();
  }

  /**
   * @internal Ends the stream unless a frame of it arrives by `deadline`,
   * in milliseconds since the epoch: the session is no longer renewed and
   * is cancelled once its create has answered, and the output fails with
   * what `late` resolves to, the session's ending when it is final and a
   * `TimeoutError` `DOMException` otherwise; the Worker's stream is then
   * finished.
   */
  answerBy(deadline: number, late: () => Promise<unknown>): void {
    if (this.#answered || this.#done) return;
    this.#answerTimer = setTimeout(
      () => {
        this.#answerTimer = undefined;
        if (this.#answered || this.#done) return;
        // Nothing waits for this session any more: it is no longer renewed,
        // and is cancelled once its create has answered.
        this.#gaveUp = true;
        this.#stopMove();
        this.#settle();
        this.#closed = true;
        this.#forget();
        this.#unstarted = true;
        this.#abandonUnstarted();
        void late().then((error) => {
          this.fail(error);
          this.#release();
        });
      },
      Math.max(0, deadline - Date.now()),
    );
  }

  /**
   * @internal The stream's first frame, which also stays on `output`; or
   * `undefined` once the output ended or failed before one arrived.
   */
  answer(): Promise<SessionOutput | undefined> {
    if (this.#answered) return Promise.resolve(this.#firstFrame);
    if (this.#done || this.#gaveUp) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      this.#answerWaiter = resolve;
    });
  }

  /** Ends the wait of `answer`, if one is pending, with `frame`. */
  #answerWith(frame: SessionOutput | undefined): void {
    const waiter = this.#answerWaiter;
    this.#answerWaiter = undefined;
    waiter?.(frame);
  }

  /** @internal Calls `settled` once the open is answered or ends. */
  onSettled(settled: (opened: boolean) => void): void {
    this.#settled = settled;
    if (this.#answered || this.#done || this.#gaveUp) this.#settle();
  }

  #settle(): void {
    const settled = this.#settled;
    this.#settled = undefined;
    settled?.(this.#firstFrame?.type === "opened");
  }

  /** Stops the wait for the endpoint's first frame. */
  #stopAnswerTimer(): void {
    this.#settle();
    if (this.#answerTimer === undefined) return;
    clearTimeout(this.#answerTimer);
    this.#answerTimer = undefined;
  }

  /**
   * @internal Lets the session be reattached when its stream is lost:
   * `reattach` opens it again from a cursor, and `watchLapse` tells the
   * connector what to call, while it is reattached, when the platform no
   * longer holds the session. `tty` says whether it has a terminal.
   */
  reattachable(
    tty: boolean,
    reattach: (cursor: number, signal: AbortSignal) => Promise<void>,
    watchLapse: (lapsed: () => void) => () => void,
    endLost: () => Promise<void>,
  ): void {
    this.#piped = !tty;
    this.#reattach = reattach;
    this.#watchLapse = watchLapse;
    this.#endLost = endLost;
  }

  /**
   * Ends a session without a terminal whose input may have been lost: its
   * output ends as broken with `inputLost`, it is no longer renewed, and
   * its process is ended over an attachment of its own, as the reference
   * contract does. When that attachment cannot be made, the process ends
   * at the latest when the session's lease lapses.
   */
  #inputLost(): void {
    this.#closed = true;
    this.#forget();
    this.#end(true, true);
    void this.#endLost?.().catch(() => undefined);
  }

  /**
   * Whether the stream just lost may be reattached: the session asked for
   * it, its first frame was `opened` and its last has not arrived, the
   * caller has not closed it or cancelled its output, and no reattach is
   * under way.
   */
  #mayReattach(): boolean {
    return (
      this.#reattach !== undefined &&
      this.#id !== undefined &&
      this.#firstFrame?.type === "opened" &&
      !this.#finished &&
      !this.#closed &&
      !this.#done &&
      !this.#gaveUp &&
      this.#resuming === undefined
    );
  }

  /**
   * Reattaches the session after its stream was lost, as the reference
   * contract does. A session without a terminal whose stream carried
   * standard input is not reattached, since some of it may not have
   * arrived: its output ends as broken with `inputLost`. Any other session
   * is opened again from its cursor, at once and then after pauses whose
   * bound doubles from {@link REATTACH_PAUSE_MS} to
   * {@link REATTACH_PAUSE_MAX_MS}, or are longer when the platform asks for a
   * longer one. While the Computer's machine does not answer, the bound doubles
   * to {@link REATTACH_AWAY_MAX_MS} and what the platform asks for is not
   * waited for, since the machine can be back sooner. This goes on for at most
   * {@link COMPUTER_SESSION_LEASE_MS} from the loss. Its renewals carry on meanwhile. It is given up, its renewals
   * stopped and its output ended as the loss would have ended it, when an
   * attempt fails in a way another cannot get past, when the platform no
   * longer holds the session, or at the bound.
   */
  async #resume(): Promise<void> {
    const reattach = this.#reattach;
    if (reattach === undefined) return;
    if (this.#piped && this.#stdinSent) {
      this.#inputLost();
      return;
    }
    const resuming = new AbortController();
    this.#resuming = resuming;
    const signal = resuming.signal;
    const unwatch = this.#watchLapse?.(() => {
      this.#giveUp(resuming);
    });
    // The bound holds whatever an attempt waits for, such as a new dock
    // held back by the edge: the session is never renewed past it without
    // a stream.
    const bound = setTimeout(() => {
      this.#giveUp(resuming);
    }, COMPUTER_SESSION_LEASE_MS);
    const until = Date.now() + COMPUTER_SESSION_LEASE_MS;
    let pause = REATTACH_PAUSE_MS;
    try {
      for (;;) {
        try {
          await reattach(this.#cursor, signal);
          return;
        } catch (error) {
          if (signal.aborted) return;
          const away = machineAway(error);
          // What the pause grew to while the machine was away holds up no
          // other failure, such as a connection that is not back yet.
          const wait = away
            ? reattachPause(pause, undefined)
            : reattachPause(Math.min(pause, REATTACH_PAUSE_MAX_MS), error);
          if (reattachFinal(error) || Date.now() + wait > until) {
            this.#giveUp(resuming);
            return;
          }
          await delay(wait, signal);
          pause = Math.min(
            2 * pause,
            away ? REATTACH_AWAY_MAX_MS : REATTACH_PAUSE_MAX_MS,
          );
        }
      }
    } catch {
      // The reattach was stopped: the session was closed or given up.
    } finally {
      clearTimeout(bound);
      unwatch?.();
    }
  }

  /**
   * Gives up the reattach `resuming`: the session is no longer renewed,
   * since no stream carries it, and its output ends as the loss that
   * started the reattach would have ended it.
   */
  #giveUp(resuming: AbortController): void {
    if (this.#resuming !== resuming) return;
    this.#stopResume();
    this.#closed = true;
    this.#forget();
    this.#end(this.#lossBroken);
  }

  /** Stops a reattach under way; the frames written meanwhile are dropped. */
  #stopResume(): void {
    const resuming = this.#resuming;
    this.#resuming = undefined;
    this.#queued = [];
    this.#queuedBytes = 0;
    resuming?.abort();
  }

  /**
   * @internal Sends `open`, a stream's open in mode `reattach`, on `path`,
   * which then carries the session, and resolves once the endpoint answers
   * it `opened`. Rejects with a {@link ReattachRefusal} when the endpoint
   * answers it with an error frame, a `FrameError` when its answer is not
   * an `opened` that answers the session's mode, a `TimeoutError`
   * `DOMException` when no answer arrives by `deadline`, in milliseconds
   * since the epoch, an `Error` when the stream ends first, and `signal`'s
   * reason when it aborts; `path` is then finished and carries nothing
   * more.
   */
  resumeOn(
    path: StreamPath,
    open: Uint8Array,
    deadline: number,
    signal: AbortSignal,
  ): Promise<void> {
    const finish = (): void => {
      path.detach();
      path.finish();
    };
    if (this.#resuming === undefined || signal.aborted) {
      finish();
      return Promise.reject(
        signal.aborted
          ? abortReason(signal)
          : new Error("the session's reattach was stopped"),
      );
    }
    this.#path = path;
    this.#released = false;
    this.#reader = new FrameReader(false);
    return new Promise<void>((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.#resumeAnswer = undefined;
      };
      const fail = (error: unknown): void => {
        settle();
        if (this.#path === path) this.#released = true;
        finish();
        // Every caller passes an Error: a refusal, a timeout, the signal's.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(error);
      };
      const onAbort = (): void => {
        fail(abortReason(signal));
      };
      const timer = setTimeout(
        () => {
          fail(
            new DOMException(
              "the reattached stream was not answered in time",
              "TimeoutError",
            ),
          );
        },
        Math.max(0, deadline - Date.now()),
      );
      signal.addEventListener("abort", onAbort, { once: true });
      this.#resumeAnswer = {
        resolve: () => {
          settle();
          resolve();
        },
        reject: fail,
      };
      path.send(open);
    });
  }

  /**
   * Judges the first frame of a reattached stream: an `opened` that
   * answers the session's mode lets the session continue on the stream,
   * as {@link #adopt} does; anything else fails the reattach. Returns
   * whether the frames after it are the session's.
   */
  #answerResume(frame: SessionOutput): boolean {
    const answer = this.#resumeAnswer;
    if (answer === undefined) return true;
    if (frame.type === "error") {
      answer.reject(new ReattachRefusal(frame.code));
      return false;
    }
    if (frame.type !== "opened" || frame.session !== this.#id) {
      answer.reject(
        new FrameError(
          "the reattached stream's first frame is not the session's opened",
        ),
      );
      return false;
    }
    try {
      validateOpenedFor(frame, this.#mode);
    } catch (cause) {
      answer.reject(
        new FrameError(
          "the endpoint's opened does not answer the stream's mode",
          {
            cause,
          },
        ),
      );
      return false;
    }
    answer.resolve();
    return this.#adopt(frame);
  }

  /**
   * The session continues on its reattached stream, whose `opened` is
   * `opened`. Output the endpoint no longer held is reported by an
   * `opened` with `dropped` set and `cursor` at the output that follows,
   * as the reference contract does; output it sends again that was
   * delivered is skipped. A session without a terminal that was sent
   * standard input while it was reattached is ended, as its input may not
   * have arrived whole, and its output ends as broken with `inputLost`.
   * Otherwise the input's end is sent again when it was sent, then the
   * frames written meanwhile. Returns whether the session goes on.
   */
  #adopt(opened: Extract<SessionOutput, { type: "opened" }>): boolean {
    const queued = this.#queued;
    this.#stopResume();
    if (this.#piped && this.#stdinSent) {
      this.#path.send(encodeFrame({ type: "end" }));
      this.#release();
      this.#closed = true;
      this.#forget();
      this.#end(true, true);
      return false;
    }
    const resumed = opened.cursor;
    if (resumed !== undefined) {
      if (opened.dropped === true || resumed > this.#cursor) {
        const at = Math.max(resumed, this.#cursor);
        this.#cursor = at;
        this.#controller.enqueue({
          type: "opened",
          session: opened.session,
          cursor: at,
          dropped: true,
        });
      } else if (resumed < this.#cursor) {
        this.#skip = this.#cursor - resumed;
      }
    }
    if (this.#piped && this.#inputClosed) {
      this.#path.send(encodeFrame({ type: "close_input" }));
    }
    for (const frame of queued) this.#path.send(frame);
    return true;
  }

  /**
   * Delivers one frame of the session's output: output a reattached stream
   * sends again is skipped, the cursor counts stdout and stderr, and the
   * session's last frame is noted.
   */
  #deliver(frame: SessionOutput): void {
    let out = frame;
    if (out.type === "stdout" || out.type === "stderr") {
      if (this.#skip > 0) {
        const n = Math.min(this.#skip, out.data.length);
        this.#skip -= n;
        if (n === out.data.length) return;
        out = { type: out.type, data: out.data.subarray(n) };
      }
      this.#cursor += out.data.length;
    } else if (out.type === "exit") {
      this.#exited = true;
      this.#finished = !this.#endsWithSave;
    } else if (out.type === "saved" || out.type === "error") {
      this.#finished = true;
    }
    this.#controller.enqueue(out);
  }

  /** @internal The session's create answered. */
  served(id: string, pending: PendingOpen | undefined): void {
    this.#id = id;
    if (!this.#answered && !this.#closed && !this.#done)
      this.#pending = pending;
    // A session closed before its create answered is not renewed.
    if (this.#closed) this.#forget();
    this.#abandonUnstarted();
  }

  /**
   * Judges the stream's first frame: whether the session never started,
   * and that an `opened` answers the open's mode. Throws a `FrameError`
   * for an `opened` that does not.
   */
  #first(frame: SessionOutput): void {
    if (this.#answered) return;
    this.#answered = true;
    this.#refuse = undefined;
    this.#pending = undefined;
    this.#resend = undefined;
    this.#kept = undefined;
    if (frame.type === "opened") {
      try {
        validateOpenedFor(frame, this.#mode);
      } catch (cause) {
        // The session is no longer renewed, as a session closed on
        // purpose is not; its lease ends it.
        this.#closed = true;
        this.#forget();
        throw new FrameError(
          "the endpoint's opened does not answer the stream's mode",
          { cause },
        );
      }
    }
    if (frame.type === "error" && UNSTARTED_CODES.has(frame.code)) {
      this.#unstarted = true;
      this.#abandonUnstarted();
    }
    this.#firstFrame = frame;
    this.#stopAnswerTimer();
    this.#answerWith(frame);
  }

  /** Cancels a session that never started, once its ID is known. */
  #abandonUnstarted(): void {
    if (!this.#unstarted || this.#abandoned || this.#id === undefined) return;
    this.#abandoned = true;
    this.#abandon(this.#id);
  }

  /** @internal The session's create failed. */
  fail(error: unknown): void {
    if (this.#refuse?.()) return;
    this.#stopAnswerTimer();
    this.#stopMove();
    this.#stopResume();
    this.#answerWith(undefined);
    if (this.#done) return;
    this.#done = true;
    this.#controller.error(error);
  }

  /**
   * An unbound session can outlast the first stream. Retire that stream
   * before awaiting the grant. Only bytes written after this point may
   * queue for the new stream, which never enters recovery a second time.
   */
  #recover(refusal: SessionOutput): boolean {
    const pending = this.#pending;
    if (
      pending === undefined ||
      this.#resend === undefined ||
      this.#kept?.length !== 0 ||
      this.#closed ||
      this.#lost !== undefined
    )
      return false;
    this.#pending = undefined;
    this.#resend = undefined;
    this.#moving = pending.stop;
    // Acquire the reservation before detaching the last stream.
    const opening = pending.reopen();
    this.#path.detach();
    this.#release();
    this.#reader = new FrameReader(false);
    if (this.#answerTimer !== undefined) clearTimeout(this.#answerTimer);
    // Until the replacement answers, the endpoint's refusal is the only
    // answer. Deliver it through the ordinary first-frame cancellation.
    this.#refuse = () => {
      if (pending.closing.aborted) return false;
      this.#stopMove();
      this.#first(refusal);
      this.#deliver(refusal);
      this.#release();
      this.#done = true;
      this.#controller.close();
      return true;
    };
    this.#answerTimer = setTimeout(() => {
      this.fail(refusal);
    }, 20_000);
    opening.catch((error: unknown) => {
      if (!pending.stop.signal.aborted) this.fail(error);
    });
    return true;
  }

  /**
   * @internal Bytes of the stream arrived. On a raw stream, every byte after
   * `opened` reaches the output as stdout, as it arrived.
   */
  receive(bytes: Uint8Array): void {
    if (this.#done || this.#gaveUp) return;
    if (this.#raw) {
      if (bytes.length > 0) {
        this.#controller.enqueue({ type: "stdout", data: bytes });
      }
      return;
    }
    try {
      for (const frame of this.#reader.push(bytes)) {
        if (this.#resumeAnswer !== undefined) {
          if (!this.#answerResume(frame)) return;
          continue;
        }
        if (
          frame.type === "error" &&
          frame.code === "not_granted" &&
          this.#recover(frame)
        )
          return;
        this.#first(frame);
        this.#deliver(frame);
      }
      if (this.#reader.raw) {
        this.#raw = true;
        const rest = this.#reader.takeRaw();
        if (rest.length > 0) {
          this.#controller.enqueue({ type: "stdout", data: rest });
        }
      }
    } catch (error) {
      if (error instanceof FrameError) {
        this.fail(error);
        this.#release();
        return;
      }
      throw error;
    }
  }

  /**
   * @internal The stream ended. One that ended before its first frame,
   * while the stream may still be sent again, waits for the create's
   * answer, within the open's deadline.
   */
  ended(broken: boolean, shutdown = false): void {
    this.#released = true;
    if (shutdown) {
      this.#stopMove();
      this.#stopResume();
      this.#end(true);
      return;
    }
    const answer = this.#resumeAnswer;
    if (answer !== undefined) {
      answer.reject(
        new Error("the reattached stream ended before it was answered"),
      );
      return;
    }
    if (!this.#answered && this.#resend !== undefined && !this.#done) {
      this.#lost = broken;
      return;
    }
    if (this.#mayReattach()) {
      this.#lossBroken = broken;
      void this.#resume();
      return;
    }
    this.#end(broken);
  }

  /**
   * Ends the output: as broken when `broken`, and with `inputLost` when
   * input a session without a terminal was sent may not have arrived.
   */
  #end(broken: boolean, inputLost = false): void {
    if (this.#refuse?.()) return;
    this.#stopAnswerTimer();
    this.#answerWith(undefined);
    this.#released = true;
    // A session whose output ends broken is carried by no stream: it
    // leaves the renewals at once, so its lease ends it.
    if (broken && !this.#closed) {
      this.#closed = true;
      this.#forget();
    }
    // An open given up on fails with its reason once the read settles.
    if (this.#done || this.#gaveUp) return;
    this.#done = true;
    if (broken) {
      this.#controller.enqueue(
        inputLost ? { type: "broken", inputLost: true } : { type: "broken" },
      );
    }
    this.#controller.close();
  }
}

/**
 * One System Console session of a Full VM Computer, from the moment its
 * endpoint answered `opened`: the raw bytes of the machine's own console.
 * `output` carries the console's output and `write` types on the console,
 * with no framing.
 *
 * The first `replayBytes` bytes of `output` are the output the console holds
 * of the machine's current start; the console's live output follows them,
 * so a caller can tell the kept output from live output. Every session
 * of a machine sees the same console, and each may type on that console.
 * The console is 80 columns by 24 rows and takes no resize.
 *
 * The session ends when either side closes it: `output` closes once the
 * endpoint has ended the stream, and errors when the connection carrying it
 * is lost. A System Console session is never reattached.
 */
export interface ComputerSystemConsoleStream {
  /** The session's ID, from the endpoint's answer. */
  readonly id: string;
  /**
   * How many of the first bytes of `output` are the console's kept output
   * of the machine's current start, as stated in the endpoint's `opened`.
   * The bytes after them are live output.
   */
  readonly replayBytes: number;
  /**
   * The console's raw output, in order. It closes when the endpoint ends
   * the stream, and errors when the connection carrying it is lost.
   */
  readonly output: ReadableStream<Uint8Array>;
  /**
   * Types raw bytes on the console, in order. Bytes written after `close`
   * are dropped.
   *
   * @param data the bytes to type
   */
  write(data: Uint8Array): void;
  /**
   * Ends the session: its stream alone is finished, never the connection
   * that carries it, and the session's renewals stop. The Computer
   * keeps running. Calling it again does nothing.
   */
  close(): void;
}

/**
 * One session of a Computer's graphical desktop, from the moment the
 * desktop answered: the raw bytes of the Remote Framebuffer protocol,
 * version 3.8. `output` carries what the desktop sends, its greeting first,
 * and `write` sends to the desktop, with no framing.
 *
 * Every session of a Computer shows the same desktop. The session ends when
 * either side closes the stream, and the desktop runs on: `output` closes
 * once the endpoint has ended the stream, and errors when the connection
 * carrying the session is lost. A desktop session is never reattached.
 */
export interface ComputerDesktopStream {
  /** The session's ID, from the endpoint's answer. */
  readonly id: string;
  /**
   * What the desktop sends, in order. It closes when the endpoint ends the
   * stream, and errors when the connection carrying it is lost.
   */
  readonly output: ReadableStream<Uint8Array>;
  /**
   * Sends raw bytes to the desktop, in order. Bytes written after `close`
   * are dropped.
   *
   * @param data the bytes to send
   */
  write(data: Uint8Array): void;
  /**
   * Ends the session: its stream alone is finished, never the connection
   * that carries it, and the session's renewals stop. The desktop and the
   * programs on it keep running. Calling it again does nothing.
   */
  close(): void;
}

/** A raw stream the endpoint answered: its `opened`, and its bytes. */
interface RawSession {
  readonly opened: Extract<SessionOutput, { readonly type: "opened" }>;
  readonly stream: ComputerDesktopStream;
}

/**
 * The raw stream `session` opens, named `what` in its errors: resolves once
 * its endpoint answered `opened`, which {@link SessionStream} has judged to
 * carry what its mode's carries. An error frame before `opened`, or a
 * stream that ends before it, closes the session and rejects with
 * `refused`'s error for the endpoint's code, or else with an `Error` naming
 * the code when it is one token.
 */
async function rawSession(
  session: ComputerSessionStream,
  what: string,
  refused: (code: string) => Error | undefined = () => undefined,
): Promise<RawSession> {
  const reader = session.output.getReader();
  const first = await reader.read().catch((error: unknown) => {
    session.close();
    throw error;
  });
  if (first.done || first.value.type !== "opened") {
    session.close();
    const code = first.value?.type === "error" ? first.value.code : "";
    throw (
      refused(code) ??
      new Error(
        `${what} did not open${/^[a-z][a-z0-9_-]{0,63}$/u.test(code) ? `: ${code}` : ""}`,
      )
    );
  }
  reader.releaseLock();
  let closed = false;
  const stream: ComputerDesktopStream = {
    id: first.value.session,
    output: session.output.pipeThrough(
      new TransformStream<SessionOutput, Uint8Array>({
        transform(frame, controller) {
          if (frame.type === "stdout") controller.enqueue(frame.data);
          else if (frame.type === "broken")
            controller.error(new Error(`${what} connection was lost`));
        },
      }),
    ),
    write(data: Uint8Array): void {
      if (!closed) session.write(data);
    },
    close(): void {
      if (closed) return;
      closed = true;
      session.close();
    },
  };
  return { opened: first.value, stream };
}

/** The System Console `session` opens. */
async function systemConsole(
  session: ComputerSessionStream,
): Promise<ComputerSystemConsoleStream> {
  const { opened, stream } = await rawSession(session, "the System Console");
  return Object.freeze({ ...stream, replayBytes: opened.replayBytes ?? 0 });
}

/**
 * The desktop `session` opens or looks at. The endpoint's `no_desktop`
 * rejects with a {@link ComputerNoDesktopError}, and its
 * `desktop_not_running` with a {@link ComputerDesktopNotRunningError}.
 */
async function desktop(
  session: ComputerSessionStream,
): Promise<ComputerDesktopStream> {
  const { stream } = await rawSession(session, "the desktop", (code) => {
    switch (code) {
      case "no_desktop":
        return new ComputerNoDesktopError();
      case "desktop_not_running":
        return new ComputerDesktopNotRunningError();
      default:
        return undefined;
    }
  });
  return Object.freeze(stream);
}
