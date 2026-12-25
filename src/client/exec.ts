// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import type { ComputerSession } from "../api/computer-session.js";
import type {
  ComputerConnector,
  ComputerSessionStream,
  SessionOpen,
  SessionOutput,
} from "../computer-connection/connector.js";
import {
  CommandSaveError,
  CommandSessionError,
  ExitError,
  TransportError,
  type CommandOutput,
} from "../errors.js";
import { abortable, managedSignal } from "../internal/abort.js";
import { signalOption } from "../internal/options.js";
import {
  pollUntil,
  saveResultPauses,
  type PauseSchedule,
  type WaitEvents,
} from "../wait.js";
import { connectorWaitEvents } from "../computer-connection/connector.js";
import { sessionChange } from "./changes.js";
import type { CallOptions } from "./common.js";
import { optionalNumber } from "./records.js";

/** The most output of one stream a command keeps, in bytes. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * The total time after process exit to confirm a save, in milliseconds.
 */
const SAVE_WAIT_MS = 30_000;

/**
 * How long after process exit, and then how often, a save the stream has not
 * reported is looked up in the session's record, in milliseconds. A Computer's
 * endpoint holds the outcomes of a limited number of commands, so a save can
 * end without a word on the stream; one that ends sooner costs no lookup.
 */
const SAVE_RECORD_EVERY_MS = 5_000;

/** Runs a command. */
export interface ExecOptions extends CallOptions {
  /**
   * Ends the command when aborted: the session closes and the call rejects
   * with the signal's reason.
   */
  readonly signal?: AbortSignal;
  /**
   * Starts the command only once the Computer's machine has finished
   * starting its services, as {@link SessionOpen.waitUntilReady} describes;
   * `signal` bounds that wait too. `false` or absent starts the command
   * without that wait. A wait that runs out rejects with a
   * {@link CommandSessionError} whose `code` is `machine_not_ready`: nothing
   * ran.
   */
  readonly waitUntilReady?: boolean;
  /**
   * Returns only once the command's changes are saved, so a download, a fork
   * or a list of versions after it holds what the command wrote. The wait ends
   * after 30 seconds, with `save: "unconfirmed"` while the outcome is not
   * known. With automatic saving off a command's end saves nothing, so there
   * is nothing to wait for: the call returns with `save: "off"`, and only the
   * Computer's `save` saves. `false` or absent returns at the command's end,
   * with `save: "pending"`.
   */
  readonly waitForSave?: boolean;
}

/** What became of the files a command wrote. */
export type CommandSave =
  /**
   * The call returned at the command's end and did not wait for the save, so
   * its changes may not be saved yet. With automatic saving on, IDYL saves them
   * by itself; with it off, nothing is saved until a save is asked for. A save
   * that fails later is not reported by this call. The Computer's `save` saves
   * and reports the outcome, whatever automatic saving is, and `waitForSave`
   * in {@link ExecOptions} waits for it in the call.
   */
  | "pending"
  /** Its changes are saved, as the version `version`. */
  | "published"
  /** There was nothing to save. */
  | "unchanged"
  /**
   * Automatic saving was off when the session was admitted. The command ends
   * without triggering an automatic save.
   */
  | "off"
  /** The outcome could not be read. Its save remains the platform's to finish. */
  | "unconfirmed";

/**
 * A command that ran to its end, with exit code 0. With `waitForSave`, its
 * save did not fail either. It carries the command's `stdout` and `stderr`, as
 * {@link CommandOutput} describes.
 */
export interface ExecResult extends CommandOutput {
  /** Always 0: any other exit rejects with {@link ExitError}. */
  readonly exitCode: 0;
  /** What became of the files the command wrote. */
  readonly save: CommandSave;
  /** The saved version its changes became, when `save` is `published`. */
  readonly version?: number;
}

/**
 * The argument list of a command: a string runs through `/bin/sh -c`, so its
 * pipes, quotes and variables work; a list runs its program as given. Throws a
 * `TypeError` for an empty string; the session open judges a list.
 */
export function commandOf(command: string | readonly string[]): string[] {
  if (typeof command === "string") {
    if (command.trim() === "") throw new TypeError("command is required");
    return ["/bin/sh", "-c", command];
  }
  if (!Array.isArray(command)) {
    throw new TypeError("command must be a string or a list of arguments");
  }
  return [...(command as readonly string[])];
}

/** One stream's output, held up to its bound. */
class Collected {
  readonly #decoder = new TextDecoder();
  #text = "";
  #bytes = 0;

  /** Adds `data`; returns whether the stream is still within its bound. */
  add(data: Uint8Array): boolean {
    this.#bytes += data.byteLength;
    if (this.#bytes > MAX_OUTPUT_BYTES) return false;
    this.#text += this.#decoder.decode(data, { stream: true });
    return true;
  }

  get text(): string {
    return this.#text + this.#decoder.decode();
  }
}

/** What is known of a session's save. */
interface SaveState {
  readonly outcome: string;
  readonly revision?: number;
  readonly reason?: string;
}

type SaveRead = (
  session: string,
  signal: AbortSignal | undefined,
) => Promise<ComputerSession>;

/**
 * Opens a session on `computer`. A session that opens only after `signal`
 * aborted is closed, since the caller has already left. An open that waits
 * until the Computer's machine is ready is given `signal` too, so it opens
 * no further session once `signal` aborts.
 */
export async function openSession(
  connector: ComputerConnector,
  computer: string,
  open: SessionOpen,
  signal: AbortSignal | undefined,
): Promise<ComputerSessionStream> {
  signal?.throwIfAborted();
  const opening =
    open.waitUntilReady === true && signal !== undefined
      ? connector.open(computer, open, { signal })
      : connector.open(computer, open);
  return await bounded(opening, signal).catch((error: unknown) => {
    opening.then(
      (late) => {
        late.close();
      },
      () => undefined,
    );
    throw error;
  });
}

/**
 * Runs the command `open` names on the Computer `computer` and returns its
 * output and what became of its changes: `pending` as soon as the command has
 * ended when `open` asks for no save result, and the save's outcome otherwise.
 * The session closes however the call ends.
 */
export async function runCommand(
  connector: ComputerConnector,
  computer: string,
  open: SessionOpen,
  readSession: SaveRead,
  signal: AbortSignal | undefined,
): Promise<ExecResult> {
  const session = await openSession(connector, computer, open, signal);
  const stdout = new Collected();
  const stderr = new Collected();
  // Set once the session reports output it no longer held when it was
  // reattached.
  let outputLost = false;
  const output = (): CommandOutput => ({
    stdout: stdout.text,
    stderr: stderr.text,
    ...(outputLost ? { outputLost: true as const } : {}),
  });
  const reader = session.output.getReader();
  let id = session.id;
  let exit: { readonly code?: number; readonly signal?: string } | undefined;
  let saved: SaveState | undefined;
  try {
    while (exit === undefined) {
      const { done, value: frame } = await bounded(reader.read(), signal);
      if (done) break;
      switch (frame.type) {
        case "opened":
          id = frame.session;
          if (frame.dropped === true) outputLost = true;
          break;
        case "stdout":
        case "stderr":
          if (!(frame.type === "stdout" ? stdout : stderr).add(frame.data)) {
            throw new CommandSessionError("output_too_large", output());
          }
          break;
        case "exit":
          // The endpoint sends all stdout and stderr before exit. Only its
          // save result can follow a successful process exit.
          exit = frame;
          break;
        case "saved":
          saved = frame;
          break;
        case "error":
          throw new CommandSessionError(frame.code, output());
        case "broken":
          throw new CommandSessionError("broken", output());
        default:
          break;
      }
    }
    if (exit === undefined) {
      throw new CommandSessionError("no_exit", output());
    }
    const state: SaveState | undefined =
      open.saveResult === false
        ? undefined
        : (saved ??
          (await saveAfterExit(
            reader,
            connector,
            id,
            readSession,
            output,
            signal,
          )));
    if (state?.outcome === "failed") {
      throw new CommandSaveError(state.reason, exit.code, output());
    }
    if (exit.code !== 0 || exit.signal !== undefined) {
      throw new ExitError(exit.code, exit.signal, output());
    }
    return Object.freeze({
      exitCode: 0,
      ...output(),
      save: state === undefined ? "pending" : saveOf(state.outcome),
      ...(state?.revision === undefined ? {} : { version: state.revision }),
    });
  } finally {
    session.close();
    void reader.cancel().catch(() => undefined);
  }
}

/**
 * Waits for the save frame. The session's record states the save instead when
 * the stream is lost, or when it says nothing for {@link SAVE_RECORD_EVERY_MS}.
 */
async function saveAfterExit(
  reader: ReadableStreamDefaultReader<SessionOutput>,
  connector: ComputerConnector,
  id: string | undefined,
  read: SaveRead,
  output: () => CommandOutput,
  signal: AbortSignal | undefined,
): Promise<SaveState> {
  signal?.throwIfAborted();
  const until = performance.now() + SAVE_WAIT_MS;
  const wait = managedSignal(signal, SAVE_WAIT_MS, "command save wait expired");
  const streamEnded = new AbortController();
  const recorded =
    id === undefined
      ? undefined
      : silentSave(
          id,
          read,
          AbortSignal.any([wait.signal, streamEnded.signal]),
        );
  try {
    for (;;) {
      const next = await abortable(
        recorded === undefined
          ? reader.read()
          : Promise.race([reader.read(), recorded]),
        wait.signal,
      );
      if ("outcome" in next) return next;
      const { done, value } = next;
      if (done || value.type === "broken") break;
      if (value.type === "saved") return value;
      if (value.type === "error")
        throw new CommandSessionError(value.code, output());
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (wait.signal.aborted) return { outcome: "unconfirmed" };
    if (
      !(error instanceof TransportError) ||
      (error.code !== "network_error" && error.code !== "timeout")
    ) {
      throw error;
    }
  } finally {
    streamEnded.abort();
    wait.cleanup();
  }

  const remaining = until - performance.now();
  if (id === undefined || remaining <= 0) return { outcome: "unconfirmed" };
  return await sessionSave(
    id,
    read,
    signal,
    remaining,
    connectorWaitEvents(connector, undefined, sessionChange(id)),
  );
}

/**
 * The save `session`'s record states while the stream says nothing of it,
 * first read {@link SAVE_RECORD_EVERY_MS} from now and then as often. It never
 * settles once `signal` has aborted, or while the record states no save.
 */
async function silentSave(
  session: string,
  read: SaveRead,
  signal: AbortSignal,
): Promise<SaveState> {
  const state = await sessionSave(
    session,
    read,
    signal,
    SAVE_WAIT_MS,
    undefined,
    { initial: true, pauses: () => SAVE_RECORD_EVERY_MS },
  ).catch(() => undefined);
  return state === undefined || state.outcome === "unconfirmed"
    ? await new Promise<never>(() => undefined)
    : state;
}

function saveOf(outcome: string): CommandSave {
  return outcome === "published" || outcome === "unchanged" || outcome === "off"
    ? outcome
    : "unconfirmed";
}

/**
 * The save of a session that sent no save result, as the platform records it.
 * Reads use the time remaining since process exit and pause according to
 * {@link saveResultPauses}, or to `schedule`, which can also put a pause before
 * the first read. A failed read is retried within that budget. An unknown
 * outcome at expiry leaves the command's save unconfirmed.
 */
async function sessionSave(
  session: string,
  read: SaveRead,
  signal: AbortSignal | undefined,
  remaining: number,
  events: WaitEvents | undefined,
  schedule: { readonly initial?: true; readonly pauses: PauseSchedule } = {
    pauses: saveResultPauses(),
  },
): Promise<SaveState> {
  let stated: SaveState | undefined;
  try {
    await pollUntil<true>(
      { timeoutMs: remaining, ...signalOption(signal) },
      {
        ...schedule,
        ...(events === undefined ? {} : { events }),
        read: async (readSignal) => {
          try {
            readSignal.throwIfAborted();
            const result = await abortable(
              read(session, readSignal),
              readSignal,
            );
            stated = statedSave(result.status.save);
          } catch (error) {
            if (readSignal.aborted) throw error;
          }
          return true;
        },
        met: () => stated !== undefined,
        timeoutMessage: () => "",
      },
    );
  } catch {
    // Every read failure is repeated, so the wait ends early only when it
    // is cancelled or runs out of time.
    signal?.throwIfAborted();
  }
  return stated ?? { outcome: "unconfirmed" };
}

/** The most recent save state the session reported. */
function statedSave(
  save: ComputerSession["status"]["save"],
): SaveState | undefined {
  switch (save?.state) {
    case "saved": {
      const version = optionalNumber(save.version);
      return {
        outcome: "published",
        ...(version === undefined ? {} : { revision: version }),
      };
    }
    case "unchanged":
    case "off":
      return { outcome: save.state };
    case "failed":
      return {
        outcome: "failed",
        ...(save.reason === undefined ? {} : { reason: save.reason }),
      };
    default:
      return undefined;
  }
}

async function bounded<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  return signal === undefined ? await work : await abortable(work, signal);
}
