// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { ERROR_CODE_COMPUTER_UNREACHABLE, isApiCode } from "../src/index.js";
import { validateComputerCellErrorReason } from "../src/api/computer-cell.js";
import { json } from "./fakes/control-plane.js";
import { FakeNetwork, computerRecord, computersPath } from "./fakes/network.js";

const id = "01954e20-7540-7ec4-93ec-14f783e6ab04";
const byId = `${computersPath}/by-id/${id}`;
const operationId = "01954e20-7540-7ec4-93ec-14f783e6ab41";

describe("an unreachable Computer", () => {
  it("carries the execution state on both reads and a listing", async () => {
    const computer = computerRecord({ execution: "unreachable" });
    const network = new FakeNetwork((request) =>
      request.url.pathname === computersPath
        ? json({ items: [computer], totalCount: 1 })
        : json({ computer }),
    );
    const { computers } = network.client();
    const byName = await computers.get("api-dev");
    const byIdentity = await computers.getById(id);
    const listed = [];
    for await (const item of computers.list()) listed.push(item);
    expect(
      [byName, byIdentity, ...listed].map((c) => c.snapshot.execution),
    ).toEqual(["unreachable", "unreachable", "unreachable"]);
    expect(network.computerCalls()).toEqual([
      `GET ${computersPath}/api-dev`,
      `GET ${byId}`,
      `GET ${computersPath}?subnet=550000000002`,
    ]);
    validateComputerCellErrorReason("computer-unreachable");
  });

  for (const [action, collection] of [
    ["wake", "wakes"],
    ["sleep", "sleeps"],
    ["save", "commits"],
  ] as const) {
    it(`preserves retry advice and any accepted id without replaying a ${action}`, async () => {
      const accepted = action !== "wake";
      const network = new FakeNetwork((request) => {
        if (request.url.pathname === byId)
          return json({ computer: computerRecord() });
        if (accepted && request.method === "POST") {
          return json({ id: operationId, state: "pending" }, 202);
        }
        const response = json(
          {
            error: "Try again shortly.",
            code: "COMPUTER_UNREACHABLE",
            ...(accepted ? { details: { operationId } } : {}),
          },
          409,
        );
        response.headers.set("Retry-After", "60");
        return response;
      });
      const computer = await network.client().computers.getById(id);
      const error: unknown = await computer[action]().catch((e: unknown) => e);
      expect(isApiCode(error, ERROR_CODE_COMPUTER_UNREACHABLE)).toBe(true);
      expect(error).toMatchObject({
        status: 409,
        retryAfterMs: 60_000,
        detail: "Try again shortly.",
        ...(accepted ? { details: { operationId } } : {}),
      });
      expect(network.computerCalls()).toEqual([
        `GET ${byId}`,
        `POST ${byId}/${collection}`,
        ...(accepted ? [`GET ${byId}/${collection}/${operationId}`] : []),
      ]);
    });
  }
});
