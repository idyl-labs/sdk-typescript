// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import * as operations from "../api/computer-operations.js";
import type { NamespaceScope } from "../api/types.js";
import type { PlacementContext } from "../internal/context.js";
import { namespaceResource, storageChild } from "../internal/apipath.js";
import { requireNonBlank, signalOption } from "../internal/options.js";
import { resolvePlacement } from "../internal/routing.js";
import { decodeValue, type Shape } from "../internal/strictdecode.js";
import { parseComputerOperationId } from "../resource/uuid-id.js";
import type { RequestOptions } from "../request.js";
import { pathById, sameOperation, submission } from "./storage.js";

/**
 * Wakes and sleeps of a Computer, each an operation resource as
 * {@link operations.ComputerWake} and {@link operations.ComputerSleep}
 * describe. A create answers at once, pending or finished; the caller reads
 * the operation until its state is no longer `pending`. Every call
 * addresses the Computer either by name or, in its `ById` form, by its
 * stable ID, and needs `computer:update`. A read whose answer names another
 * operation is refused with a `TransportError` (`invalid_response`).
 */
export interface ComputerOperationMethods {
  /**
   * Asks for the Computer addressed by name to be woken. The answer is
   * `awake` at once when the Computer is already awake, and otherwise
   * `pending` until its execution has started.
   */
  createWake(
    address: string,
    request: operations.CreateComputerWakeRequest,
    requestOptions?: RequestOptions,
  ): Promise<operations.ComputerWake>;
  /** Asks for the Computer addressed by its stable ID to be woken, as {@link ComputerOperationMethods.createWake} does. */
  createWakeById(
    address: string,
    request: operations.CreateComputerWakeRequest,
    requestOptions?: RequestOptions,
  ): Promise<operations.ComputerWake>;
  /** Reads a wake of the Computer addressed by name. */
  getWake(
    address: string,
    operation: string,
    requestOptions?: RequestOptions,
  ): Promise<operations.ComputerWake>;
  /** Reads a wake of the Computer addressed by its stable ID. */
  getWakeById(
    address: string,
    operation: string,
    requestOptions?: RequestOptions,
  ): Promise<operations.ComputerWake>;
  /**
   * Asks for the Computer addressed by name to be put to sleep. The answer
   * is `asleep` at once when the Computer is already asleep, and otherwise
   * `pending` until its files have been saved, its sessions ended and its
   * execution released.
   */
  createSleep(
    address: string,
    request: operations.CreateComputerSleepRequest,
    requestOptions?: RequestOptions,
  ): Promise<operations.ComputerSleep>;
  /** Asks for the Computer addressed by its stable ID to be put to sleep, as {@link ComputerOperationMethods.createSleep} does. */
  createSleepById(
    address: string,
    request: operations.CreateComputerSleepRequest,
    requestOptions?: RequestOptions,
  ): Promise<operations.ComputerSleep>;
  /** Reads a sleep of the Computer addressed by name. */
  getSleep(
    address: string,
    operation: string,
    requestOptions?: RequestOptions,
  ): Promise<operations.ComputerSleep>;
  /** Reads a sleep of the Computer addressed by its stable ID. */
  getSleepById(
    address: string,
    operation: string,
    requestOptions?: RequestOptions,
  ): Promise<operations.ComputerSleep>;
}

type ComputerPath = (scope: NamespaceScope) => string;

type HandleOperations = Pick<
  ComputerOperationMethods,
  "createWakeById" | "getWakeById" | "createSleepById" | "getSleepById"
>;

/** Wakes and sleeps for a handle always use its ID. */
export function operationsForHandles(
  context: PlacementContext,
): HandleOperations {
  return operationsAt(context, pathById);
}

/** Composes the wake and sleep routes on the client's placement and transport. */
function operationsAt(
  context: PlacementContext,
  computerPath: (address: string) => ComputerPath,
): HandleOperations {
  async function exchange<T>(
    path: ComputerPath,
    method: "GET" | "POST",
    collection: "wakes" | "sleeps",
    shape: Shape<T>,
    requestOptions: RequestOptions,
    member?: string,
    body?: unknown,
    repeatable?: boolean,
  ): Promise<T> {
    const resolved = await resolvePlacement(
      context,
      signalOption(requestOptions.signal),
    );
    const value = await context.state.transport.json<unknown>(
      method,
      resolved.endpoint,
      storageChild(path(resolved.scope), collection, member),
      {
        ...signalOption(requestOptions.signal),
        ...(body === undefined ? {} : { body }),
        ...(repeatable === undefined ? {} : { repeatable }),
      },
    );
    return decodeValue(value, shape, "lenient");
  }
  return {
    async createWakeById(address, request, options = {}) {
      const path = computerPath(address);
      const body = submission(
        request,
        operations.createComputerWakeRequestShape,
      );
      return await exchange(
        path,
        "POST",
        "wakes",
        operations.computerWakeShape,
        options,
        undefined,
        body,
        // Two wakes start a Computer once, and the second answers for that
        // start. A second rescue wake is refused, as the Computer is awake,
        // unless its key names the first.
        request.rescue !== true || (request.idempotencyKey ?? "") !== "",
      );
    },
    async getWakeById(address, operation, options = {}) {
      const path = computerPath(address);
      const id = parseComputerOperationId(operation);
      return sameOperation(
        await exchange(
          path,
          "GET",
          "wakes",
          operations.computerWakeShape,
          options,
          id,
        ),
        id,
      );
    },
    async createSleepById(address, request, options = {}) {
      const path = computerPath(address);
      const body = submission(
        request,
        operations.createComputerSleepRequestShape,
      );
      return await exchange(
        path,
        "POST",
        "sleeps",
        operations.computerSleepShape,
        options,
        undefined,
        body,
      );
    },
    async getSleepById(address, operation, options = {}) {
      const path = computerPath(address);
      const id = parseComputerOperationId(operation);
      return sameOperation(
        await exchange(
          path,
          "GET",
          "sleeps",
          operations.computerSleepShape,
          options,
          id,
        ),
        id,
      );
    },
  };
}

/** The same operations under both addressing forms. */
export function computerOperationMethods(
  context: PlacementContext,
): ComputerOperationMethods {
  const named = operationsAt(context, (address) => {
    requireNonBlank(address, "computer name");
    return (scope) => namespaceResource(scope, "computers", address);
  });
  return {
    ...operationsForHandles(context),
    createWake: named.createWakeById,
    getWake: named.getWakeById,
    createSleep: named.createSleepById,
    getSleep: named.getSleepById,
  };
}
