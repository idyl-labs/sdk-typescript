// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import type { AccessKeyId } from "../resource/uuid-id.js";

/**
 * An automation key's public record. Bearer keys omit a public key and
 * have an empty thumbprint. Neither kind of record carries a secret.
 *
 * Only the fields the package reads are declared; anything else a served
 * record carries is ignored. `expiresAt` is absent for a key with no
 * expiry, `lastUsedAt` until the key has been exchanged, and `revokedAt`
 * until it is revoked. The timestamps are RFC 3339 instants.
 */
export interface AccessKey {
  readonly id: AccessKeyId;
  readonly name: string;
  readonly description?: string;
  readonly keyThumbprint: string;
  readonly bearer?: boolean;
  readonly expiresAt?: string;
  readonly createdAt?: string;
  readonly lastUsedAt?: string;
  readonly revokedAt?: string;
}
