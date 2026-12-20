// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import type { AccessKey as AccessKeyRecord } from "../api/iam-entities.js";
import { isApiKey } from "../credential.js";
import { TransportError } from "../errors.js";
import type { ServiceState } from "../internal/context.js";
import { isRecord } from "../internal/envelopes.js";
import { coordinate, keyProfile } from "../internal/dpop.js";
import { isUuidId } from "../resource/uuid-id.js";
import { accessKeysService } from "../services/access-keys.js";
import {
  encodeFile,
  fileOf,
  type AccessKeyFile,
  type PrivateJwk,
} from "./access-key-file.js";
import { requireText, signalOf, type CallOptions } from "./common.js";

/**
 * The public record of a key, without its bearer value or private key.
 */
export interface AccessKey {
  /**
   * The key's ID, a lowercase canonical UUID, which {@link AccessKeys.revoke}
   * takes.
   */
  readonly id: string;
  /** The key's name, as it was created. */
  readonly name: string;
  /** What the key is for; absent when it was created without one. */
  readonly description?: string;
  /** True for a bearer API key. Absent for a key file. */
  readonly bearer?: boolean;
  /** The RFC 7638 SHA-256 thumbprint of a registered public key, empty for a bearer API key. */
  readonly keyThumbprint: string;
  /** When it expires, as an RFC 3339 instant; absent for a key with no expiry. */
  readonly expiresAt?: string;
  /** When it was created, as an RFC 3339 instant. */
  readonly createdAt?: string;
  /** When it was last exchanged for an access token; absent until it has been. */
  readonly lastUsedAt?: string;
  /** When it was revoked; absent for a key in use. */
  readonly revokedAt?: string;
}

/**
 * A newly created access key: its record, and the access key file that
 * holds its private key. `keyFile` is the file's text, returned here and
 * never again: write it where only its owner can read it, and keep it out
 * of logs and source control. `file` is the same file ready for
 * `accessKeyCredentials`, its private key held non-extractable.
 */
export interface CreatedAccessKey {
  /** The key's record, as registered by IDYL. */
  readonly accessKey: AccessKey;
  /** The access key file's text, which holds the private key. */
  readonly keyFile: string;
  /** The same file, parsed, with its private key held non-extractable. */
  readonly file: AccessKeyFile;
}

/** A bearer API key. Store `apiKey` securely at creation. The value is shown only once. */
export interface CreatedApiKey {
  /** Public metadata, including the ID to use for revocation. */
  readonly accessKey: AccessKey;
  /** The one-time bearer value to put in a secret manager as `IDYL_API_KEY`. */
  readonly apiKey: string;
}

/** Creates an access key. */
export interface CreateAccessKeyOptions extends CallOptions {
  /** The key's name: 1 to 128 characters. */
  readonly name: string;
  /** What the key is for, shown with its record; none when absent or empty. */
  readonly description?: string;
  /** When the key expires; a key with none never expires. */
  readonly expiresAt?: Date | string;
}

/**
 * The access keys of the person the client's credential authenticates as,
 * for programs and servers. Use `createApiKey` for a bearer API key or
 * `create` for a key file. Both exchange for short-lived tokens bound to
 * a signing key. Creating or revoking either kind of key requires a
 * person's sign-in session. A malformed ID throws a `TypeError` before
 * the client sends a request.
 *
 * @example
 * ```ts
 * const issued = await idyl.accessKeys.createApiKey({ name: "agent-key" });
 * await idyl.secrets.create({
 *   name: "agent-key",
 *   value: issued.apiKey,
 *   origins: ["https://identity.idyl.sh"],
 *   credential: { type: "authorization-token", scheme: "Bearer" },
 * });
 * console.log(issued.accessKey.id);
 * ```
 */
export interface AccessKeys {
  /**
   * Creates a bearer API key for `IDYL_API_KEY`. Keep the value in a
   * secret manager. The key inherits the caller's permissions in this
   * Account. Only the creation response carries the value.
   *
   * @throws {@link TypeError} the name, description or expiry is invalid
   * @throws {@link ApiError} IDYL refuses the request
   * @throws {@link TransportError} the request fails or the response
   *   lacks the bearer value or its public record
   */
  createApiKey(options: CreateAccessKeyOptions): Promise<CreatedApiKey>;
  /**
   * Creates an access key: generates an Ed25519 key pair with WebCrypto,
   * registers its public half, and returns the record and the key file.
   * The private key never leaves the runtime except in the returned file.
   *
   * @throws {@link TypeError} `name` is blank, `description` is not a
   *   string, `expiresAt` is not a valid instant, or the client was built
   *   from explicit endpoints without a `network`, which the key file names;
   *   nothing is sent
   * @throws {@link ApiError} IDYL refuses the request
   * @throws {@link TransportError} the request does not complete, or the
   *   response does not name the key that was registered
   */
  create(options: CreateAccessKeyOptions): Promise<CreatedAccessKey>;
  /**
   * Every access key, without any private key.
   *
   * @throws {@link ApiError} IDYL refuses the request
   * @throws {@link TransportError} the request does not complete, or the
   *   response carries no key records
   */
  list(options?: CallOptions): Promise<readonly AccessKey[]>;
  /**
   * Revokes one access key. A revoked key is never exchanged again, and
   * tokens it obtained stop authorizing within the platform's
   * authorization cache lifetime.
   *
   * @param accessKeyId The key's `id`, a lowercase canonical UUID.
   * @throws {@link TypeError} `accessKeyId` is not a lowercase canonical
   *   UUID; nothing is sent
   * @throws {@link ApiError} IDYL refuses the request
   * @throws {@link TransportError} the request does not complete
   */
  revoke(accessKeyId: string, options?: CallOptions): Promise<void>;
}

/** What creating an access key reads from its client. */
export interface AccessKeyHost {
  readonly state: ServiceState;
  /** The client's network domain; absent for a client built from endpoints alone. */
  readonly network: string | undefined;
  /** The Account the client's credential acts as. */
  account(options?: CallOptions): Promise<{ readonly id: string }>;
}

function keyRequest({ name, description, expiresAt }: CreateAccessKeyOptions) {
  requireText(name, "access key name");
  if (description !== undefined && typeof description !== "string") {
    throw new TypeError("description must be a string");
  }
  const expiry = instant(expiresAt);
  return {
    name,
    ...(description === undefined || description === "" ? {} : { description }),
    ...(expiry === undefined ? {} : { expiresAt: expiry }),
  };
}

/** Builds the access keys of the person the client's credential authenticates as. */
export function accessKeys(host: AccessKeyHost): AccessKeys {
  const service = accessKeysService(host.state);
  return Object.freeze({
    async createApiKey(options: CreateAccessKeyOptions) {
      const { accessKey, apiKey } = await service.create(
        { ...keyRequest(options), bearer: true },
        signalOf(options),
      );
      const record = keyOf(accessKey);
      if (!isApiKey(apiKey) || record.bearer !== true || !isUuidId(record.id)) {
        throw new TransportError(
          "invalid_response",
          "invalid API key creation response",
        );
      }
      return Object.freeze({ accessKey: record, apiKey });
    },
    async create(options: CreateAccessKeyOptions) {
      const request = keyRequest(options);
      const { network } = host;
      if (network === undefined) {
        throw new TypeError(
          "network is required to create an access key file: the client was built from endpoints alone",
        );
      }
      const account = (await host.account(signalOf(options))).id;
      // The private key is extractable only so it can be written into the
      // file below; the file handed back holds a non-extractable copy.
      const generated = await crypto.subtle.generateKey(
        { name: "Ed25519" },
        true,
        ["sign", "verify"],
      );
      const { jwk, thumbprint } = await keyProfile(generated.publicKey);
      const { accessKey } = await service.create(
        { ...request, publicKey: jwk },
        signalOf(options),
      );
      const record = keyOf(accessKey);
      if (record.keyThumbprint !== thumbprint || !isUuidId(record.id)) {
        throw new TransportError(
          "invalid_response",
          "access key response does not name the registered key",
        );
      }
      const exported = await crypto.subtle.exportKey(
        "jwk",
        generated.privateKey,
      );
      const privateKey = privateJwkOf(exported);
      const document = {
        type: "idyl-access-key" as const,
        network,
        accessKeyId: record.id,
        account,
        privateKey,
      };
      return Object.freeze({
        accessKey: record,
        keyFile: encodeFile(document),
        file: await fileOf(document, false),
      });
    },
    async list(options?: CallOptions) {
      const records = await service.list(signalOf(options));
      return Object.freeze(records.map(keyOf));
    },
    async revoke(accessKeyId: string, options?: CallOptions) {
      await service.revoke(accessKeyId, signalOf(options));
    },
  });
}

/** The private members of a generated Ed25519 key's exported JWK. */
function privateJwkOf(exported: JsonWebKey): PrivateJwk {
  const { x, d } = exported;
  if (!coordinate(x) || !coordinate(d)) {
    throw new TypeError("generated key could not be exported");
  }
  return { kty: "OKP", crv: "Ed25519", x, d };
}

/** An expiry as the RFC 3339 instant the contract carries. */
function instant(value: Date | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const time =
    value instanceof Date
      ? value.getTime()
      : typeof value === "string"
        ? Date.parse(value)
        : Number.NaN;
  if (Number.isNaN(time)) {
    throw new TypeError("expiresAt must be a valid instant");
  }
  return new Date(time).toISOString();
}

/** The public view of a served access key record, judged as it is read. */
function keyOf(record: AccessKeyRecord): AccessKey {
  if (
    !isRecord(record) ||
    typeof record.id !== "string" ||
    typeof record.name !== "string" ||
    typeof record.keyThumbprint !== "string" ||
    (record.bearer !== undefined && typeof record.bearer !== "boolean") ||
    (record.bearer === true && record.keyThumbprint !== "")
  ) {
    throw new TransportError(
      "invalid_response",
      "access key response carries no key record",
    );
  }
  const optional = (key: keyof AccessKeyRecord) => {
    const value = record[key];
    return typeof value === "string" && value !== "" ? { [key]: value } : {};
  };
  return Object.freeze({
    id: record.id,
    name: record.name,
    ...optional("description"),
    keyThumbprint: record.keyThumbprint,
    ...(record.bearer === true ? { bearer: true } : {}),
    ...optional("expiresAt"),
    ...optional("createdAt"),
    ...optional("lastUsedAt"),
    ...optional("revokedAt"),
  });
}
