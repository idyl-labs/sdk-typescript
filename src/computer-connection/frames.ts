// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

// `workload-session/json-v2`: the frames of one session stream on a
// Computer connection, as the reference contract defines them. A frame is a
// big-endian uint32 length, then that many bytes of JSON whose first member
// names the frame's type. Byte fields are standard base64. A client encodes
// its frames in the published member order and reads the endpoint's
// frames leniently: an unknown member is ignored, and a frame of an unknown
// type is returned as such for the caller to judge.

import { validateComputerSessionHostKey } from "../api/computer-session-host-key.js";
import { decodeBase64, encodeBase64 } from "../resource/base64.js";

/** The profile every `open` names. */
export const SESSION_STREAM_PROFILE = "workload-session/json-v2";
/** The largest frame on a session stream, in bytes. */
export const MAX_FRAME_BYTES = 64 << 10;
/** The largest payload of one stdin, stdout or stderr frame, in bytes. */
export const MAX_DATA_BYTES = 32 << 10;

/**
 * The additions a client asks for in `open.features`: `save-result`, the
 * save that covers an exec, after its exit; `reattach`, a session that
 * survives the loss of its stream and ends on purpose only with `end`,
 * which this package asks for on an exec and a shell; `raw-after-opened`,
 * raw bytes in both directions from the byte after `opened`, the one
 * feature of an `ssh`, a `system-console`, a `desktop` and a `desktop-view`
 * stream, which no other mode takes; and `wait-until-ready`, a session whose
 * process starts only once the Computer's machine has finished starting its
 * services.
 * The endpoint takes it on an exec, a shell or a notebook cell, and this
 * package asks for it on an exec and a shell. The endpoint holds such a
 * session for at most 20 s before it asks the machine to start it, and
 * ends its stream with the error code `machine_not_ready` when the machine
 * is still not ready: nothing has run.
 */
export type SessionFeature =
  "save-result" | "reattach" | "raw-after-opened" | "wait-until-ready";

/**
 * What a session stream runs. An `ssh` stream carries one SSH connection:
 * its `opened` frame is the last frame in either direction, and from the
 * byte after it both directions carry raw SSH bytes. A `system-console`
 * stream carries the System Console of a Full VM Computer, its machine's
 * own console: its `opened` frame is likewise the last frame, and from the
 * byte after it the endpoint sends the console's output and the client
 * what is typed on the console, both raw. A `desktop` stream carries the
 * graphical desktop of a Computer: its `opened` frame, which names the
 * session alone, is the last frame, and from the byte after it both
 * directions carry the Remote Framebuffer protocol raw, the desktop first.
 * A `desktop-view` stream carries the same of a desktop that already runs,
 * and starts none.
 */
export type SessionMode =
  | "shell"
  | "exec"
  | "reattach"
  | "files"
  | "ssh"
  | "system-console"
  | "desktop"
  | "desktop-view";

/**
 * A terminal's size in character cells: `cols` and `rows` are whole
 * numbers from 1 to 10000 each.
 */
export interface TerminalSize {
  /** The width, in character cells. */
  readonly cols: number;
  /** The height, in character cells. */
  readonly rows: number;
}

/** A session stream's first frame. */
export interface OpenFrame {
  readonly requestID: string;
  readonly mode: SessionMode;
  readonly shell?: string;
  readonly command?: readonly string[];
  readonly tty: boolean;
  readonly size?: TerminalSize;
  readonly term?: string;
  readonly locale?: string;
  readonly session?: string;
  readonly cursor?: number;
  readonly features?: readonly SessionFeature[];
}

/** A frame the client sends. */
export type ClientFrame =
  | ({ readonly type: "open" } & OpenFrame)
  | { readonly type: "stdin"; readonly data: Uint8Array }
  | { readonly type: "resize"; readonly size: TerminalSize }
  | { readonly type: "close_input" }
  | { readonly type: "end" }
  | { readonly type: "watch"; readonly path: string }
  | { readonly type: "unwatch"; readonly path: string }
  | {
      readonly type: "read_file";
      readonly requestID: string;
      readonly path: string;
      readonly maxBytes: number;
    };

/**
 * What a folder entry is: `file`, `dir`, `symlink`, or `other` (a fifo, a
 * socket or a device). The union is open: an endpoint may name a newer
 * type, which a reader shows as it would `other`.
 */
export type FolderEntryType =
  "file" | "dir" | "symlink" | "other" | (string & Record<never, never>);

/** One entry of a folder on a Computer's live disk. */
export interface FolderEntry {
  /** The entry's name within its folder. */
  readonly name: string;
  /** What the entry is: a file, a folder, a symlink or another kind. */
  readonly type: FolderEntryType;
  /** The size in bytes; 0 for a folder. */
  readonly size: number;
  /** The permission bits (`st_mode & 0o7777`). */
  readonly mode: number;
  /** The modification time, in milliseconds since the Unix epoch. */
  readonly modified: number;
  /** Where a symlink points, as stored; only a symlink has one. */
  readonly target?: string;
}

/**
 * Why a watched folder could not be listed: `not_found` (it is missing or
 * was removed or moved away; it stays watched and is listed again if it
 * reappears), `not_folder` (the path names a file, a symlink or another
 * entry), `denied` (the Computer's user cannot read it), `too_many` (the
 * stream already watches the most folders it may; the watch was not
 * taken). The union is open for later reasons.
 */
export type FolderProblem =
  | "not_found"
  | "not_folder"
  | "denied"
  | "too_many"
  | (string & Record<never, never>);

/** A frame the endpoint sends, as read. */
export type EndpointFrame =
  | {
      readonly type: "opened";
      readonly session: string;
      readonly shell?: string;
      readonly cursor?: number;
      readonly dropped?: boolean;
      /**
       * The SSH host key of the endpoint serving an `ssh` stream, one
       * `ssh-ed25519 <base64>` line; only an `ssh` stream's `opened`
       * carries one, and it always does.
       */
      readonly hostKey?: string;
      /**
       * How many of the raw bytes after a `system-console` stream's
       * `opened` are the output its console holds of the machine's current
       * start, zero included; the console's live output follows them. Only
       * a `system-console` stream's `opened` carries one, and it always
       * does.
       */
      readonly replayBytes?: number;
      /** The files stream accepts bounded reads. */
      readonly fileRead?: boolean;
    }
  | {
      readonly type: "file_data";
      readonly requestID: string;
      readonly data: Uint8Array;
      readonly more: boolean;
      readonly problem?: string;
    }
  | { readonly type: "stdout" | "stderr"; readonly data: Uint8Array }
  | { readonly type: "exit"; readonly code?: number; readonly signal?: string }
  | {
      readonly type: "saved";
      readonly outcome: string;
      readonly revision?: number;
      readonly reason?: string;
    }
  | { readonly type: "error"; readonly code: string; readonly message?: string }
  | {
      readonly type: "listing";
      /** The folder, relative to `/workspace`; `""` is the root. */
      readonly path: string;
      /** This frame's entries, ordered by name in byte order. */
      readonly entries: readonly FolderEntry[];
      /** Whether more frames of the same pass follow. */
      readonly more: boolean;
      readonly problem?: FolderProblem;
      /** Present and true when the folder holds more entries than a pass lists. */
      readonly truncated?: boolean;
    }
  | { readonly type: "unknown"; readonly frameType: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** The JSON text of `frame`, members in the published order. */
export function frameJson(frame: ClientFrame): string {
  switch (frame.type) {
    case "open": {
      const o: Record<string, unknown> = {
        type: "open",
        profile: SESSION_STREAM_PROFILE,
        requestID: frame.requestID,
        mode: frame.mode,
      };
      if (frame.shell !== undefined) o["shell"] = frame.shell;
      if (frame.command !== undefined && frame.command.length > 0) {
        o["command"] = frame.command;
      }
      o["tty"] = frame.tty;
      if (frame.size !== undefined) {
        o["size"] = { cols: frame.size.cols, rows: frame.size.rows };
      }
      if (frame.term !== undefined) o["term"] = frame.term;
      if (frame.locale !== undefined) o["locale"] = frame.locale;
      if (frame.session !== undefined) o["session"] = frame.session;
      if (frame.cursor !== undefined) o["cursor"] = frame.cursor;
      if (frame.features !== undefined && frame.features.length > 0) {
        o["features"] = frame.features;
      }
      return JSON.stringify(o);
    }
    case "stdin":
      return JSON.stringify({ type: "stdin", data: encodeBase64(frame.data) });
    case "resize":
      return JSON.stringify({
        type: "resize",
        size: { cols: frame.size.cols, rows: frame.size.rows },
      });
    case "close_input":
    case "end":
      return JSON.stringify({ type: frame.type });
    case "read_file":
      return JSON.stringify({
        type: frame.type,
        requestID: frame.requestID,
        path: frame.path,
        maxBytes: frame.maxBytes,
      });
    case "watch":
    case "unwatch":
      return JSON.stringify({ type: frame.type, path: frame.path });
  }
}

/**
 * The bytes of `frame` on the stream: its length, then its JSON. Throws a
 * `RangeError` for a frame larger than {@link MAX_FRAME_BYTES}.
 */
export function encodeFrame(frame: ClientFrame): Uint8Array {
  const body = encoder.encode(frameJson(frame));
  if (body.length > MAX_FRAME_BYTES) {
    throw new RangeError("session frame exceeds the frame size limit");
  }
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, 4);
  return out;
}

/** Frames of stdin for `data`, each within {@link MAX_DATA_BYTES}. */
export function stdinFrames(data: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let at = 0; at < data.length; at += MAX_DATA_BYTES) {
    frames.push(
      encodeFrame({
        type: "stdin",
        data: data.subarray(at, at + MAX_DATA_BYTES),
      }),
    );
  }
  return frames;
}

/**
 * A session frame that cannot be read: one longer than the frame bound, not
 * UTF-8 JSON, not an object, or with a field of the wrong form. The stream it
 * arrived on ends, and the session's `output` fails with the same error. The
 * message is a fixed sentence naming the rule; it never carries the frame's
 * bytes.
 */
export class FrameError extends Error {
  /**
   * Builds the error. The package builds every `FrameError` a session's
   * output errors with.
   *
   * @param message a fixed sentence naming the rule the frame breaks
   * @param options `cause`, the underlying failure, when there is one
   */
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FrameError";
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : undefined;
}

function bytes(value: unknown): Uint8Array {
  if (typeof value !== "string") {
    throw new FrameError("session frame data is not base64 text");
  }
  try {
    return decodeBase64(value);
  } catch (cause) {
    throw new FrameError("session frame data is not base64 text", { cause });
  }
}

/** Reads one entry of a `listing` frame. An entry must be an object. */
function folderEntry(value: unknown): FolderEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new FrameError("session frame listing entry is not an object");
  }
  const e = value as Record<string, unknown>;
  const target = text(e["target"]);
  return {
    name: text(e["name"]) ?? "",
    type: text(e["type"]) ?? "",
    size: integer(e["size"]) ?? 0,
    mode: integer(e["mode"]) ?? 0,
    modified: integer(e["modified"]) ?? 0,
    ...(target === undefined ? {} : { target }),
  };
}

/** An `opened` frame, as read. */
export type OpenedFrame = Extract<EndpointFrame, { readonly type: "opened" }>;

/**
 * Judges an `opened` frame as the answer to an open of `mode`: an `ssh`
 * stream's carries its session and host key and nothing else, a
 * `system-console` stream's carries its session and replay length and
 * nothing else, a `desktop` or a `desktop-view` stream's carries its session
 * and nothing else, every other mode's carries no host key, and none but a
 * `system-console` stream's carries a replay length other than zero.
 * Throws a `TypeError`.
 */
export function validateOpenedFor(
  opened: OpenedFrame,
  mode: SessionMode,
): void {
  if (opened.fileRead && mode !== "files") {
    throw new TypeError("only a files stream offers file reads");
  }
  if (mode === "system-console") {
    if (opened.replayBytes === undefined) {
      throw new TypeError(
        "a system-console stream's opened carries its replay length",
      );
    }
    if (
      opened.shell !== undefined ||
      opened.cursor !== undefined ||
      opened.dropped !== undefined ||
      opened.hostKey !== undefined
    ) {
      throw new TypeError(
        "a system-console stream's opened carries its session and replay length alone",
      );
    }
    return;
  }
  if (mode === "desktop" || mode === "desktop-view") {
    if (
      opened.shell !== undefined ||
      opened.cursor !== undefined ||
      opened.dropped !== undefined ||
      opened.hostKey !== undefined ||
      opened.replayBytes !== undefined
    ) {
      throw new TypeError(
        `a ${mode} stream's opened carries its session alone`,
      );
    }
    return;
  }
  if (opened.replayBytes !== undefined && opened.replayBytes !== 0) {
    throw new TypeError(
      "only a system-console stream's opened carries a replay length",
    );
  }
  if (mode !== "ssh") {
    if (opened.hostKey !== undefined) {
      throw new TypeError("only an ssh stream's opened carries a host key");
    }
    return;
  }
  if (opened.hostKey === undefined) {
    throw new TypeError("an ssh stream's opened carries its host key");
  }
  if (
    opened.shell !== undefined ||
    opened.cursor !== undefined ||
    opened.dropped !== undefined
  ) {
    throw new TypeError(
      "an ssh stream's opened carries its session and host key alone",
    );
  }
}

/**
 * Reads one endpoint frame from its JSON text, leniently. A host key an
 * `opened` frame carries must be text, absent or null when there is none,
 * and one `ssh-ed25519` public key line, as `validateComputerSessionHostKey`
 * judges it. A replay length is carried when it is a whole number from 0 to
 * 2^53 - 1, and read as absent otherwise.
 */
export function readFrame(json: string): EndpointFrame {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (cause) {
    throw new FrameError("session frame is not JSON", { cause });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new FrameError("session frame is not an object");
  }
  const f = value as Record<string, unknown>;
  const type = text(f["type"]) ?? "";
  switch (type) {
    case "opened": {
      const shell = text(f["shell"]);
      const cursor = integer(f["cursor"]);
      const replay = integer(f["replayBytes"]);
      const replayBytes =
        replay === undefined || replay < 0 ? undefined : replay;
      const member = f["hostKey"];
      if (
        member !== undefined &&
        member !== null &&
        typeof member !== "string"
      ) {
        throw new FrameError("session frame host key is not text");
      }
      const hostKey = member ?? "";
      if (hostKey !== "") {
        try {
          validateComputerSessionHostKey(hostKey);
        } catch (cause) {
          throw new FrameError(
            "session frame host key is not one ssh-ed25519 public key line",
            { cause },
          );
        }
      }
      return {
        type,
        session: text(f["session"]) ?? "",
        ...(shell === undefined ? {} : { shell }),
        ...(cursor === undefined ? {} : { cursor }),
        ...(f["dropped"] === true ? { dropped: true } : {}),
        ...(hostKey === "" ? {} : { hostKey }),
        ...(replayBytes === undefined ? {} : { replayBytes }),
        ...(f["fileRead"] === true ? { fileRead: true } : {}),
      };
    }
    case "stdout":
    case "stderr":
      return { type, data: bytes(f["data"]) };
    case "exit": {
      const code = integer(f["code"]);
      const signal = text(f["signal"]);
      return {
        type,
        ...(code === undefined ? {} : { code }),
        ...(signal === undefined ? {} : { signal }),
      };
    }
    case "saved": {
      const revision = integer(f["revision"]);
      const reason = text(f["reason"]);
      return {
        type,
        outcome: text(f["outcome"]) ?? "",
        ...(revision === undefined ? {} : { revision }),
        ...(reason === undefined ? {} : { reason }),
      };
    }
    case "error": {
      const message = text(f["message"]);
      return {
        type,
        code: text(f["code"]) ?? "",
        ...(message === undefined ? {} : { message }),
      };
    }
    case "file_data": {
      const requestID = text(f["requestID"]);
      const data =
        f["data"] === undefined ? new Uint8Array() : bytes(f["data"]);
      const more = f["more"] === true;
      const problem = text(f["problem"]);
      if (
        !requestID ||
        data.length > MAX_DATA_BYTES ||
        (more && !data.length) ||
        (f["more"] !== undefined && typeof f["more"] !== "boolean") ||
        (f["problem"] !== undefined && (!problem || more || data.length))
      ) {
        throw new FrameError("invalid file_data frame");
      }
      return {
        type,
        requestID,
        data,
        more,
        ...(problem === undefined ? {} : { problem }),
      };
    }
    case "listing": {
      const problem = text(f["problem"]);
      return {
        type,
        path: text(f["path"]) ?? "",
        entries: Array.isArray(f["entries"])
          ? f["entries"].map(folderEntry)
          : [],
        more: f["more"] === true,
        ...(problem === undefined || problem === "" ? {} : { problem }),
        ...(f["truncated"] === true ? { truncated: true } : {}),
      };
    }
    default:
      return { type: "unknown", frameType: type };
  }
}

/**
 * Splits a session stream's bytes into frames as they arrive. A frame that
 * declares more than {@link MAX_FRAME_BYTES} is refused before it is
 * buffered. A reader for a stream that carries raw bytes after `opened`
 * reads no frame after it: the bytes that follow are left for
 * {@link FrameReader.takeRaw}.
 */
export class FrameReader {
  #buffer = new Uint8Array(0);
  readonly #rawAfterOpened: boolean;
  #opened = false;

  /**
   * @param rawAfterOpened whether the stream carries raw bytes after its
   *   `opened` frame
   */
  constructor(rawAfterOpened = false) {
    this.#rawAfterOpened = rawAfterOpened;
  }

  /** Whether a raw stream's `opened` frame has been read. */
  get raw(): boolean {
    return this.#opened;
  }

  /**
   * The bytes after a raw stream's `opened` frame that arrived with it,
   * once; empty when there are none.
   */
  takeRaw(): Uint8Array {
    const rest = this.#buffer;
    this.#buffer = new Uint8Array(0);
    return rest;
  }

  /**
   * Takes in bytes and returns every complete frame; after a raw stream's
   * `opened`, it keeps the bytes for {@link FrameReader.takeRaw} and returns
   * none.
   */
  push(chunk: Uint8Array): EndpointFrame[] {
    const joined = new Uint8Array(this.#buffer.length + chunk.length);
    joined.set(this.#buffer);
    joined.set(chunk, this.#buffer.length);
    const frames: EndpointFrame[] = [];
    let at = 0;
    while (!this.#opened) {
      if (joined.length - at < 4) break;
      const length = new DataView(
        joined.buffer,
        joined.byteOffset + at,
        4,
      ).getUint32(0);
      if (length > MAX_FRAME_BYTES) {
        throw new FrameError("session frame exceeds the frame size limit");
      }
      if (joined.length - at - 4 < length) break;
      let json: string;
      try {
        json = decoder.decode(joined.subarray(at + 4, at + 4 + length));
      } catch (cause) {
        throw new FrameError("session frame is not UTF-8", { cause });
      }
      const frame = readFrame(json);
      frames.push(frame);
      at += 4 + length;
      if (this.#rawAfterOpened && frame.type === "opened") {
        this.#opened = true;
        break;
      }
    }
    this.#buffer = joined.slice(at);
    return frames;
  }
}
