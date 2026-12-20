// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

// Secret references and usage are scoped to the same placement as Computers.
import {
  decodeComputerSecretDefaults,
  encodeReplaceComputerSecretDefaults,
  type ComputerSecretDefaults,
  type ReplaceComputerSecretDefaultsRequest,
  decodeListComputerSecretAttachmentsResponse,
  decodeListComputersBySecretResponse,
  type ListComputerSecretAttachmentsResponse,
  type ListComputersBySecretResponse,
} from "../api/computer-secrets.js";
import type { NamespaceScope } from "../api/types.js";
import {
  computerSecretUsage,
  computersBySecret,
  namespace,
} from "../internal/apipath.js";
import { usageVersionsQuery } from "../internal/listquery.js";
import {
  decodeComputerSecretUsageResponse,
  type ComputerSecretUsageResponse,
} from "../api/secret-usage.js";
import type { PlacementContext } from "../internal/context.js";
import { served } from "../internal/envelopes.js";
import { signalOption } from "../internal/options.js";
import { resolvePlacement } from "../internal/routing.js";
import type { Integer } from "../resource/json.js";
import { parseResourceId } from "../resource/uuid-id.js";

async function secretRequest<T>(
  context: PlacementContext,
  signal: AbortSignal | undefined,
  path: (scope: NamespaceScope) => string,
  name: string,
  decode: (response: unknown) => T,
  body?: unknown,
): Promise<T> {
  const options = signalOption(signal);
  const resolved = await resolvePlacement(context, options);
  const response = await context.state.transport.json<unknown>(
    body === undefined ? "GET" : "PUT",
    resolved.endpoint,
    path(resolved.scope),
    body === undefined ? options : { ...options, body },
  );
  return served(name, () => decode(response));
}

/** Reads the attachment states of the Computer `path` addresses. */
export async function listSecretAttachments(
  context: PlacementContext,
  path: (scope: NamespaceScope) => string,
  signal: AbortSignal | undefined,
): Promise<ListComputerSecretAttachmentsResponse> {
  return await secretRequest(
    context,
    signal,
    path,
    "computer secrets",
    decodeListComputerSecretAttachmentsResponse,
  );
}

/**
 * Reads every attachment of the Secret with ID `secretId` across the
 * Namespace's Computers. Throws a `TypeError` before any request when the
 * ID is not a canonical UUID.
 */
export async function listComputersBySecret(
  context: PlacementContext,
  secretId: string,
  signal: AbortSignal | undefined,
): Promise<ListComputersBySecretResponse> {
  const id = parseResourceId(secretId);
  return await secretRequest(
    context,
    signal,
    (scope) => computersBySecret(scope, id),
    "computers by secret",
    decodeListComputersBySecretResponse,
  );
}

/**
 * Counts, without listing them, the Computers of the Namespace the context
 * addresses whose settings attach the Secret with ID `secretId`, and those
 * pinned to each of `versions`. Throws a `TypeError` before any request when
 * `secretId` is not a canonical UUID or `versions` is not one a usage read
 * may name.
 */
export async function computerSecretUsageOf(
  context: PlacementContext,
  secretId: string,
  versions: readonly Integer[],
  signal: AbortSignal | undefined,
): Promise<ComputerSecretUsageResponse> {
  const id = parseResourceId(secretId);
  const query = usageVersionsQuery(versions);
  return await secretRequest(
    context,
    signal,
    (scope) => computerSecretUsage(scope, id) + query,
    "computer secret usage",
    decodeComputerSecretUsageResponse,
  );
}

/** The defaults of one Namespace on its selected subnet. */
export async function computerSecretDefaults(
  context: PlacementContext,
  request: ReplaceComputerSecretDefaultsRequest | undefined,
  signal: AbortSignal | undefined,
): Promise<ComputerSecretDefaults> {
  const body =
    request === undefined
      ? undefined
      : encodeReplaceComputerSecretDefaults(request);
  return await secretRequest(
    context,
    signal,
    (scope) => namespace(scope, "computer-default-secrets"),
    "default Secrets",
    decodeComputerSecretDefaults,
    body,
  );
}
