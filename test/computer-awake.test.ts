// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeComputer, encodeComputer } from "../src/api/computer.js";
import {
  decodeComputerAwake,
  decodeListComputerSessionsResponse,
  validateComputerAwake,
  validateComputerSessionKind,
  validateComputerSessionSummary,
  type ComputerAwake,
  type ComputerSessionSummary,
} from "../src/api/computer-awake.js";
import { awakeOf, historyEntryOf } from "../src/client/records.js";
import {
  decodeJournalEntry,
  validateJournalEntry,
  type JournalEntry,
} from "../src/api/journal.js";
import { parseEgressAllowRule } from "../src/resource/egress-allow-rule.js";
import { validateMicropodNetwork } from "../src/resource/micropod-network.js";
import { validateWorkloadNetworkEgressAllowRule } from "../src/resource/workload-network.js";
import { json } from "./fakes/control-plane.js";
import { FakeNetwork, computerRecord, computersPath } from "./fakes/network.js";

// A host in a private range, assembled at run time so this file never holds
// an address that could name an internal host.
const privateHost = [10, 1, 2, 3].join(".");

const ID = "01954e20-7540-7ec4-93ec-14f783e6ab04";
const SESSION = "01954e20-7540-7ec4-93ec-14f783e6ab21";
const ENTRY = "01954e20-7540-7ec4-93ec-14f783e6ab3c";

const counting: ComputerAwake = {
  since: "2026-01-02T04:05:06Z",
  holds: [],
  sleepsAt: "2026-01-02T04:09:38Z",
  sleepsIn: 272,
};

const terminal: ComputerSessionSummary = {
  id: SESSION as ComputerSessionSummary["id"],
  kind: "terminal",
  client: "cli",
  openedBy: "developer@example.com",
  openedAt: "2026-01-02T03:05:41Z",
  yours: true,
};

const entry = (fields: Record<string, unknown>): JournalEntry =>
  decodeJournalEntry({
    id: ENTRY,
    seq: 2,
    admittedAt: "2026-01-02T03:05:41Z",
    ...fields,
  });

describe("why a Computer is awake", () => {
  // Contract: a Computer past its time reads sleepsIn zero and is valid; every
  // other shape the contract rules out is refused by name.
  it("judges an awake state", () => {
    expect(() => {
      validateComputerAwake(counting);
    }).not.toThrow();
    expect(() => {
      validateComputerAwake({ ...counting, sleepsIn: 0 });
    }).not.toThrow();
    const refused: readonly [ComputerAwake, string][] = [
      [{ ...counting, sleepsIn: -1 }, "sleepsIn must not be negative"],
      [
        { since: counting.since, holds: [], sleepsIn: 1 },
        "sleepsAt and sleepsIn must be set together",
      ],
      [
        { since: counting.since, holds: [{ kind: "session", count: 0 }] },
        "holds[0]: a session hold must count at least one session",
      ],
      [
        { since: counting.since, holds: [{ kind: "keep-awake", count: 1 }] },
        "holds[0]: a keep-awake hold counts no sessions",
      ],
      [
        {
          since: counting.since,
          holds: [
            { kind: "keep-awake", count: 0 },
            { kind: "keep-awake", count: 0 },
          ],
        },
        "holds[1]: keep-awake is repeated",
      ],
      [
        { since: counting.since, holds: [{ kind: "future", count: 0 }] },
        'holds[0]: unknown computer awake hold kind "future"',
      ],
    ];
    for (const [awake, refusal] of refused) {
      expect(() => {
        validateComputerAwake(awake);
      }).toThrow(refusal);
    }
  });

  // Contract: a read of one Computer hands on why it is awake, with its time
  // as numbers; a Computer that reports none hands on nothing.
  it("hands on awake from a read", async () => {
    const network = new FakeNetwork((request) =>
      request.method === "GET" && request.url.pathname.endsWith("/api-dev")
        ? json({
            computer: {
              ...computerRecord(),
              execution: "running",
              awake: {
                ...counting,
                holds: [{ kind: "session", count: 2 }],
              },
            },
          })
        : undefined,
    );
    const computer = await network.client().computers.get("api-dev");
    expect(computer.snapshot.awake).toEqual({
      ...counting,
      holds: [{ kind: "session", count: 2 }],
    });
  });

  // Contract: a read and a list both hand on that a running Computer is going
  // to sleep, and a Computer that does not report it hands on nothing.
  it("hands on goingToSleep from a read and from a list", async () => {
    const going = {
      ...computerRecord(),
      execution: "running",
      goingToSleep: true,
    };
    const network = new FakeNetwork((request) => {
      if (request.method !== "GET") return undefined;
      return request.url.pathname.endsWith("/api-dev")
        ? json({ computer: going })
        : json({
            items: [going, computerRecord({ name: "other" })],
            totalCount: 2,
          });
    });
    const client = network.client();
    const read = await client.computers.get("api-dev");
    expect(read.snapshot.goingToSleep).toBe(true);
    const listed = [];
    for await (const computer of client.computers.list()) {
      listed.push(computer.snapshot);
    }
    expect(listed[0]?.goingToSleep).toBe(true);
    expect(listed[1]).not.toHaveProperty("goingToSleep");
  });

  // Contract: the golden for a Computer going to sleep reads and writes back
  // byte for byte, and false is never written.
  it("round-trips the going-to-sleep golden", () => {
    const document = readFileSync(
      new URL(
        "./conformance/fixtures/api/testdata/golden/computer.going-to-sleep.json",
        import.meta.url,
      ),
      "utf8",
    );
    const computer = decodeComputer(document);
    expect(computer.goingToSleep).toBe(true);
    expect(encodeComputer(computer)).toEqual(JSON.parse(document));
    expect(
      encodeComputer({ ...computer, goingToSleep: false }),
    ).not.toHaveProperty("goingToSleep");
  });
});

describe("a Computer's open sessions", () => {
  // Contract: sessions() reads the Computer's session collection by its ID
  // and hands on each session as served.
  it("lists them on the Computer's session collection", async () => {
    const seen: string[] = [];
    const network = new FakeNetwork((request) => {
      if (request.method === "GET" && request.url.pathname.endsWith("/api-dev"))
        return json({ computer: computerRecord() });
      if (request.method === "GET") {
        seen.push(request.url.pathname);
        return json({ items: [terminal] });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    expect(await computer.sessions()).toEqual([terminal]);
    expect(seen).toEqual([`${computersPath}/by-id/${ID}/sessions`]);
  });

  // Contract: a read carries a kind this SDK does not name, and validation
  // alone judges it.
  it("carries a newer kind and judges it apart", () => {
    const page = decodeListComputerSessionsResponse({
      items: [{ ...terminal, kind: "future" }],
    });
    const newer = page.items[0];
    expect(newer?.kind).toBe("future");
    expect(() => {
      if (newer !== undefined) validateComputerSessionSummary(newer);
    }).toThrow('unknown computer session kind "future"');
    expect(() => {
      validateComputerSessionSummary({ ...terminal, notebook: "analysis" });
    }).toThrow("notebook must be set exactly on a notebook cell");
  });
});

describe("reasons in a Computer's history", () => {
  // Contract: each reason reads back and is judged against its kind.
  it("reads and judges a wake, a sleep and a restart", () => {
    const valid = [
      entry({ kind: "wake", wake: { session: "terminal" } }),
      entry({ kind: "sleep", sleep: { reason: "idle", idleTimeout: "300s" } }),
      entry({ kind: "restart", restart: { reason: "node-lost" } }),
    ];
    for (const read of valid) {
      expect(() => {
        validateJournalEntry(read);
      }).not.toThrow();
    }
    const refused: readonly [Record<string, unknown>, string][] = [
      [
        { kind: "sleep", wake: { session: "terminal" } },
        "wake must be absent on a sleep entry",
      ],
      [{ kind: "restart" }, "restart is required on a restart entry"],
      [
        { kind: "wake", restart: { reason: "replaced" } },
        "restart must be absent on a wake entry",
      ],
      [
        { kind: "restart", restart: { reason: "future" } },
        'restart: unknown restart reason "future"',
      ],
      [
        { kind: "sleep", sleep: { reason: "future" } },
        'sleep: unknown sleep reason "future"',
      ],
      [
        { kind: "sleep", sleep: { reason: "request", idleTimeout: "300s" } },
        'sleep: idleTimeout must be absent on a "request" sleep',
      ],
    ];
    for (const [fields, refusal] of refused) {
      expect(() => {
        validateJournalEntry(entry(fields));
      }).toThrow(refusal);
    }
  });
});

describe("a Micropod's egress rules", () => {
  // Contract: a rule states either protocol and any destination form; a
  // wildcard is held apart from the name below it.
  it("parses each destination form", () => {
    expect(parseEgressAllowRule("udp:53:Example.COM")).toEqual({
      protocol: "udp",
      port: 53,
      host: "example.com",
    });
    expect(parseEgressAllowRule("tcp:443:*.example.com")).toEqual({
      protocol: "tcp",
      port: 443,
      host: "example.com",
      wildcard: true,
    });
    expect(parseEgressAllowRule("tcp:443:93.184.216.34")).toEqual({
      protocol: "tcp",
      port: 443,
      range: "93.184.216.34/32",
    });
    expect(parseEgressAllowRule("tcp:443:93.184.216.0/24")).toEqual({
      protocol: "tcp",
      port: 443,
      range: "93.184.216.0/24",
    });
  });

  // Contract: a rule that could never work is refused: local destinations,
  // host bits, IPv6, malformed wildcards and a wildcard below an IP literal.
  it("refuses a rule that could never work", () => {
    const refused: readonly [string, string][] = [
      [`tcp:443:${privateHost}`, "inside the local network range 10.0.0.0/8"],
      ["tcp:443:93.184.216.1/24", "must have no host bits set"],
      ["tcp:443:2001:db8::1", "is an IPv6 destination"],
      ["tcp:443:*.com", "must write a wildcard as *.<name>"],
      ["tcp:443:a.*.example.com", "must write a wildcard as *.<name>"],
      ["tcp:443:*.10.0.0.1", "not an IP literal"],
      ["icmp:1:example.com", 'unsupported egress protocol "icmp"'],
    ];
    for (const [rule, refusal] of refused) {
      expect(() => parseEgressAllowRule(rule)).toThrow(refusal);
    }
  });

  // Contract: the wider rules are a Micropod's alone; a Pod keeps its own.
  it("keeps a Pod to its own rules", () => {
    expect(() => {
      validateWorkloadNetworkEgressAllowRule("tcp:443:*.example.com");
    }).toThrow("must be a DNS hostname, not a wildcard");
    expect(() => {
      validateMicropodNetwork({
        class: "restricted-egress",
        egress: {
          allow: ["dns", "udp:53:example.com", "tcp:443:*.example.com"],
          denyLocalNetworks: true,
        },
      });
    }).not.toThrow();
  });
});

/** A served-object golden of the reference contract, as text. */
function goldenText(name: string): string {
  return readFileSync(
    new URL(
      `./conformance/fixtures/api/testdata/golden/${name}.json`,
      import.meta.url,
    ),
    "utf8",
  );
}

describe("the System Console and the rescue wake in what a Computer reports", () => {
  // Contract: system-console is a session kind this SDK names, wherever a
  // kind is read: a Computer's sessions and a wake entry.
  it("names the system-console session kind", () => {
    expect(() => {
      validateComputerSessionKind("system-console");
    }).not.toThrow();
    const page = decodeListComputerSessionsResponse(
      goldenText("computer-sessions.list-system-console"),
    );
    expect(page.items[0]?.kind).toBe("system-console");
    for (const item of page.items) validateComputerSessionSummary(item);
    expect(() => {
      validateJournalEntry(
        entry({ kind: "wake", wake: { session: "system-console" } }),
      );
    }).not.toThrow();
  });

  // Contract: an awake state of a rescue run says so, and the public view
  // carries it; any other run's view has no rescue member.
  it("reads a rescue run from the awake state", () => {
    const rescue = decodeComputerAwake(goldenText("computer-awake.rescue"));
    expect(rescue.rescue).toBe(true);
    validateComputerAwake(rescue);
    expect(awakeOf(rescue).rescue).toBe(true);
    expect(awakeOf(counting)).not.toHaveProperty("rescue");
  });

  // Contract: a rescue wake entry carries rescue and no session kind, and
  // is valid; one that names a session, or a wake entry with neither, is
  // refused. The public view states the session as empty and rescue true.
  it("reads and judges a rescue wake entry", () => {
    const read = decodeJournalEntry(goldenText("computer-journal.wake-rescue"));
    expect(read.wake).toEqual({ session: "", rescue: true });
    validateJournalEntry(read);
    expect(historyEntryOf(read).wake).toEqual({ session: "", rescue: true });
    expect(() => {
      validateJournalEntry(
        entry({ kind: "wake", wake: { session: "terminal", rescue: true } }),
      );
    }).toThrow(
      "wake: a rescue wake is caused by a wake request, not a session",
    );
    expect(() => {
      validateJournalEntry(entry({ kind: "wake", wake: {} }));
    }).toThrow("wake: computer session kind is required");
    expect(
      historyEntryOf(entry({ kind: "wake", wake: { session: "terminal" } }))
        .wake,
    ).toEqual({ session: "terminal" });
  });

  // Contract: a sleep entry's forced member reads as the reference contract
  // writes it, and the public view carries it beside the discard, present
  // only when true, as the wire omits it when false.
  it("reads a forced sleep entry", () => {
    const forced = entry({
      kind: "sleep",
      sleep: { reason: "request", forced: true },
    });
    validateJournalEntry(forced);
    expect(historyEntryOf(forced).sleep).toEqual({
      reason: "request",
      discardedUnsavedChanges: false,
      forced: true,
    });
    expect(
      historyEntryOf(entry({ kind: "sleep", sleep: { reason: "idle" } })).sleep,
    ).toEqual({
      reason: "idle",
      discardedUnsavedChanges: false,
    });
  });
});

describe("unsaved work not restored in a Computer's history", () => {
  const work = {
    keptAt: "2026-01-02T03:04:07Z",
    bytes: 1048576,
    basedOn: 4,
    reason: "head-moved",
  };

  // Contract: the entry reads as served, is valid with each reason this SDK
  // names, and its public view carries the kept work as numbers; a size and
  // a version of zero are readings and are carried.
  it("reads and judges an entry of each reason", () => {
    const read = decodeJournalEntry(
      goldenText("computer-journal.unsaved-work-not-restored"),
    );
    validateJournalEntry(read);
    expect(historyEntryOf(read).unsavedWorkNotRestored).toEqual(work);
    const unknownSize = decodeJournalEntry(
      goldenText("computer-journal.unsaved-work-not-restored-unknown-size"),
    );
    validateJournalEntry(unknownSize);
    expect(historyEntryOf(unknownSize).unsavedWorkNotRestored).toEqual({
      keptAt: "2026-01-02T03:04:07Z",
      bytes: 0,
      basedOn: 0,
      reason: "node-removed",
    });
    for (const reason of [
      "head-moved",
      "store-unreadable",
      "store-mismatch",
      "committed-unheard",
      "no-room",
      "node-removed",
      "not-taken-up",
    ]) {
      expect(() => {
        validateJournalEntry(
          entry({
            kind: "unsaved-work-not-restored",
            unsavedWorkNotRestored: { ...work, reason },
          }),
        );
      }).not.toThrow();
    }
    expect(
      historyEntryOf(entry({ kind: "restart", restart: { reason: "failed" } }))
        .unsavedWorkNotRestored,
    ).toBeUndefined();
    const partly = decodeJournalEntry(
      goldenText("computer-journal.unsaved-work-partly-restored"),
    );
    validateJournalEntry(partly);
    expect(historyEntryOf(partly).unsavedWorkNotRestored).toEqual({
      keptAt: "2026-01-02T03:04:07Z",
      bytes: 65536,
      basedOn: 4,
      reason: "no-room",
      result: "partly-restored",
    });
  });

  // Contract: a reason this SDK does not name is carried and judged apart;
  // every other shape the contract rules out is refused by name.
  it("refuses what the contract rules out", () => {
    const newer = entry({
      kind: "unsaved-work-not-restored",
      unsavedWorkNotRestored: { ...work, reason: "future" },
    });
    expect(newer.unsavedWorkNotRestored?.reason).toBe("future");
    expect(historyEntryOf(newer).unsavedWorkNotRestored?.reason).toBe("future");
    const refused: readonly [Record<string, unknown>, string][] = [
      [
        {
          kind: "unsaved-work-not-restored",
          unsavedWorkNotRestored: { ...work, reason: "future" },
        },
        'unsavedWorkNotRestored: unknown unsaved work not restored reason "future"',
      ],
      [
        {
          kind: "unsaved-work-not-restored",
          unsavedWorkNotRestored: { ...work, result: "partly-restored" },
        },
        "unsavedWorkNotRestored: a partly restored entry states the reason no-room",
      ],
      [
        {
          kind: "unsaved-work-not-restored",
          unsavedWorkNotRestored: { ...work, result: "future" },
        },
        'unsavedWorkNotRestored: unknown unsaved work result "future"',
      ],
      [
        { kind: "unsaved-work-not-restored" },
        "unsavedWorkNotRestored is required on an unsaved-work-not-restored entry",
      ],
      [
        {
          kind: "unsaved-work-not-restored",
          unsavedWorkNotRestored: { ...work, reason: "" },
        },
        "unsavedWorkNotRestored: unsaved work not restored reason is required",
      ],
      [
        {
          kind: "unsaved-work-not-restored",
          unsavedWorkNotRestored: { ...work, keptAt: "0001-01-01T00:00:00Z" },
        },
        "unsavedWorkNotRestored: keptAt is required",
      ],
      [
        {
          kind: "unsaved-work-not-restored",
          unsavedWorkNotRestored: { ...work, bytes: -1 },
        },
        "unsavedWorkNotRestored: bytes must be non-negative",
      ],
      [
        {
          kind: "unsaved-work-not-restored",
          unsavedWorkNotRestored: { ...work, basedOn: -1 },
        },
        "unsavedWorkNotRestored: basedOn must be non-negative",
      ],
      [
        {
          kind: "unsaved-work-not-restored",
          version: 5,
          unsavedWorkNotRestored: work,
        },
        "unsaved-work-not-restored entries own no version",
      ],
      [
        {
          kind: "unsaved-work-not-restored",
          save: { trigger: "release" },
          unsavedWorkNotRestored: work,
        },
        "cell, executionSettings, and save must be absent on an unsaved-work-not-restored entry",
      ],
      [
        {
          kind: "restart",
          restart: { reason: "failed" },
          unsavedWorkNotRestored: work,
        },
        "unsavedWorkNotRestored must be absent on a restart entry",
      ],
    ];
    for (const [fields, refusal] of refused) {
      expect(() => {
        validateJournalEntry(entry(fields));
      }).toThrow(refusal);
    }
  });
});
