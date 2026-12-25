// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ApiError,
  ERROR_CODE_RATE_LIMITED,
  Computer,
  Idyl,
  SAVE_REASON_ACCOUNT_STORAGE_LIMIT,
  SAVE_REASON_COMPUTER_SIZE,
  SAVE_REASON_NAME_LIMIT,
  TransportError,
  isApiCode,
} from "../src/index.js";
import { errorResponse, json } from "./fakes/control-plane.js";
import {
  decodeListComputerSizesResponse,
  encodeListComputerSizesResponse,
  validateComputerSizeInfo,
  validateListComputerSizesResponse,
} from "../src/api/computer-size.js";
import {
  FakeNetwork,
  computerRecord,
  computersPath,
  endpoints,
} from "./fakes/network.js";

const ID = "01954e20-7540-7ec4-93ec-14f783e6ab04";
const byId = `${computersPath}/by-id/${ID}`;
const OPERATION = "01954e20-7540-7ec4-93ec-14f783e6ab41";
const ENTRY = "01954e20-7540-7ec4-93ec-14f783e6ab13";

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => {
      throw new Error("expected the call to fail");
    },
    (error: unknown) => error,
  );
}

describe("idyl.computers.create", () => {
  // Contract: a create states the settings in the contract's spellings and
  // returns a handle on the served Computer.
  it("creates a Computer with its settings", async () => {
    let sent: unknown;
    const network = new FakeNetwork((request, body) => {
      if (request.method === "POST" && request.url.pathname === computersPath) {
        sent = body;
        return json({ computer: computerRecord() }, 201);
      }
      return undefined;
    });
    const computer = await network.client().computers.create({
      name: "api-dev",
      image: "ubuntu-24.04",
      cpu: "2",
      memory: "4Gi",
      network: "internet",
      env: { NODE_ENV: "development" },
      idleTimeout: "10m",
      autoSave: false,
      idempotencyKey: "create-1",
    });
    expect(computer).toBeInstanceOf(Computer);
    expect(computer.id).toBe(ID);
    expect(computer.name).toBe("api-dev");
    expect(sent).toEqual({
      name: "api-dev",
      subnet: "550000000002",
      spec: {
        idleTimeout: "600s",
        autoSave: false,
        execution: {
          image: { idyl: "ubuntu-24.04" },
          cpu: "2",
          memory: "4Gi",
          network: { class: "internet" },
          variables: [{ name: "NODE_ENV", value: "development" }],
        },
      },
      idempotencyKey: "create-1",
      client: "sdk",
    });
  });

  // Contract: a Computer saves its whole system. A caller without types that
  // asks for anything else is refused before a request, and one that states
  // `false` gets what it asked for, with nothing sent.
  it("refuses to save only /workspace", async () => {
    const bodies: unknown[] = [];
    const network = new FakeNetwork((request, body) => {
      if (request.method === "POST" && request.url.pathname === computersPath) {
        bodies.push(body);
        return json({ computer: computerRecord() }, 201);
      }
      return undefined;
    });
    const { computers } = network.client();
    // @ts-expect-error a create takes no workspaceOnly
    const refused = computers.create({ name: "api-dev", workspaceOnly: true });
    await expect(refused).rejects.toThrow(
      new TypeError("workspaceOnly: a Computer saves its whole system"),
    );
    expect(network.plane.requests).toEqual([]);
    // @ts-expect-error a create takes no workspaceOnly
    await computers.create({ name: "api-dev", workspaceOnly: false });
    expect(bodies).toEqual([
      { name: "api-dev", subnet: "550000000002", client: "sdk" },
    ]);
  });

  // Contract: a size is sent by the name stated, with no CPU or memory beside
  // it, and only its form is judged before a request.
  it("creates and updates a Computer by size name", async () => {
    const bodies: unknown[] = [];
    const network = new FakeNetwork((request, body) => {
      if (request.method === "POST" && request.url.pathname === computersPath) {
        bodies.push(body);
        return json({ computer: computerRecord() }, 201);
      }
      if (request.method === "PATCH") {
        bodies.push(body);
        return json({ computer: computerRecord() });
      }
      return undefined;
    });
    const { computers } = network.client();
    const computer = await computers.create({
      name: "api-dev",
      size: "extra-large",
    });
    await computer.update({ size: "small" });
    expect(bodies).toEqual([
      {
        name: "api-dev",
        subnet: "550000000002",
        spec: { execution: { size: "extra-large" } },
        client: "sdk",
      },
      { size: "small", client: "sdk" },
    ]);
    await expect(
      computers.create({ name: "api-dev", size: "Small" }),
    ).rejects.toThrow(/must be 1 to 32 lowercase letters/u);
    await expect(
      computers.create({ name: "api-dev", size: "small", cpu: "2" }),
    ).rejects.toThrow("must not be stated with cpu or memory");
    await expect(
      computer.update({ size: "small", memory: null }),
    ).rejects.toThrow("must not be stated with cpu or memory");
    expect(bodies).toHaveLength(2);
  });

  // Contract: the sizes are read from the metadata endpoint with no credential
  // and no Account, in the platform's order, as the platform names them; the
  // package holds no list of its own.
  it("lists the sizes with no credential", async () => {
    const requests: Request[] = [];
    const client = new Idyl({
      endpoints,
      fetch: (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return Promise.resolve(
          json({
            items: [
              {
                name: "tiny",
                label: "Tiny",
                cpu: "1",
                memory: "2Gi",
                disk: "10Gi",
                default: true,
                laterField: true,
              },
              {
                name: "extra-large",
                label: "Extra large",
                cpu: "16",
                memory: "32Gi",
                disk: "160Gi",
                names: 16_000_000,
                default: false,
              },
            ],
          }),
        );
      },
    });
    const sizes = await client.computers.sizes();
    expect(sizes).toEqual([
      {
        name: "tiny",
        label: "Tiny",
        cpu: "1",
        memory: "2Gi",
        disk: "10Gi",
        default: true,
      },
      {
        name: "extra-large",
        label: "Extra large",
        cpu: "16",
        memory: "32Gi",
        disk: "160Gi",
        names: 16_000_000,
        default: false,
      },
    ]);
    expect(sizes[0]).not.toHaveProperty("names");
    expect(Object.isFrozen(sizes)).toBe(true);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(new URL(request?.url ?? "").href).toBe(
      `${endpoints.meta}/v1/computer-sizes`,
    );
    expect(request?.method).toBe("GET");
    expect(request?.headers.get("authorization")).toBeNull();
    expect(request?.headers.get("dpop")).toBeNull();
  });

  // Contract: a size's name limit is optional on the wire. A size that states
  // none validates and writes none back, one that states it carries it, and
  // a negative limit is refused.
  it("judges a size's name limit", () => {
    const bare = {
      name: "xs",
      label: "XS",
      cpu: "1",
      memory: "2Gi",
      disk: "10Gi",
      default: true,
    };
    const read = decodeListComputerSizesResponse({
      items: [
        bare,
        { ...bare, name: "small", names: 2_000_000, default: false },
      ],
    });
    expect(() => {
      validateListComputerSizesResponse(read);
    }).not.toThrow();
    expect(read.items.map((size) => size.names)).toEqual([
      undefined,
      2_000_000,
    ]);
    expect(encodeListComputerSizesResponse(read)["items"]).toEqual([
      bare,
      { ...bare, name: "small", names: 2_000_000, default: false },
    ]);
    const [first] = read.items;
    expect(() => {
      if (first !== undefined)
        validateComputerSizeInfo({ ...first, names: -1 });
    }).toThrow(new TypeError("names must not be negative"));
  });

  // Contract: an invalid setting is refused by field before any request.
  it("refuses an invalid setting before any request", async () => {
    const network = new FakeNetwork();
    const { computers } = network.client();
    await expect(
      computers.create({ name: "api-dev", cpu: "two" }),
    ).rejects.toThrow(/^cpu: /u);
    await expect(
      computers.create({ name: "api-dev", memory: "4 GB" }),
    ).rejects.toThrow(/^memory: /u);
    await expect(
      computers.create({ name: "api-dev", idleTimeout: "soon" }),
    ).rejects.toThrow(/^idleTimeout: /u);
    await expect(computers.create({ name: " " })).rejects.toThrow(
      "computer name is required",
    );
    expect(network.computerCalls()).toEqual([]);
  });
});

describe("the client a change records", () => {
  // Contract: a create and an update state the kind of client making them,
  // `sdk` unless the caller names another, and the history records it; a
  // client this SDK does not name is refused before any request.
  it("states the client on create and update", async () => {
    const sent: unknown[] = [];
    const network = new FakeNetwork((request, body) => {
      if (request.method === "POST" && request.url.pathname === computersPath) {
        sent.push(body);
        return json({ computer: computerRecord() }, 201);
      }
      if (request.method === "PATCH" && request.url.pathname === byId) {
        sent.push(body);
        return json({ computer: computerRecord() });
      }
      return undefined;
    });
    const { computers } = network.client();
    const computer = await computers.create({
      name: "api-dev",
      client: "console",
    });
    await computer.update({ shell: "/bin/sh", client: "console" });
    await computer.update({ idleTimeout: "never", client: "cli" });
    expect(sent).toEqual([
      { name: "api-dev", subnet: "550000000002", client: "console" },
      { shell: "/bin/sh", client: "console" },
      { idleTimeout: "never", client: "cli" },
    ]);
    const unknown = "unknown" as "sdk";
    await expect(
      computers.create({ name: "api-dev", client: unknown }),
    ).rejects.toThrow('client must be "sdk", "console" or "cli"');
    await expect(
      computer.update({ shell: "/bin/sh", client: unknown }),
    ).rejects.toThrow('client must be "sdk", "console" or "cli"');
    await expect(computer.update({ client: "console" })).rejects.toThrow(
      "update states no field",
    );
    expect(sent).toHaveLength(3);
  });
});

describe("images and allowed destinations", () => {
  // Contract: an image is a catalogue name, on a create and on an update.
  // An image reference is refused before a request, never sent as a name.
  it("takes an image by its catalogue name alone", async () => {
    const sent: unknown[] = [];
    const network = new FakeNetwork((request, body) => {
      if (request.method === "POST" && request.url.pathname === computersPath) {
        sent.push(body);
        return json({ computer: computerRecord() }, 201);
      }
      return undefined;
    });
    const { computers } = network.client();
    const computer = await computers.create({
      name: "api-dev",
      image: "debian-13-machine",
    });
    expect(sent).toMatchObject([
      { spec: { execution: { image: { idyl: "debian-13-machine" } } } },
    ]);
    const refused = /^image: must be 1 to 63 lowercase letters/u;
    const before = network.plane.requests.length;
    for (const image of [
      "ghcr.io/example/toolbox:1.4",
      "python:3.12",
      "registry.example.com/team/image@sha256:" + "a".repeat(64),
    ]) {
      await expect(
        computers.create({ name: "api-dev", image }),
      ).rejects.toThrow(refused);
      await expect(computer.update({ image })).rejects.toThrow(refused);
    }
    expect(network.plane.requests).toHaveLength(before);
  });

  // Contract: a restricted-egress network states what it allows; local
  // networks stay denied while it does.
  it("creates and updates a restricted-egress network with its allow list", async () => {
    const sent: unknown[] = [];
    const network = new FakeNetwork((request, body) => {
      if (request.method === "POST" && request.url.pathname === computersPath) {
        sent.push(body);
        return json({ computer: computerRecord() }, 201);
      }
      if (request.method === "PATCH" && request.url.pathname === byId) {
        sent.push(body);
        return json({ computer: computerRecord() });
      }
      return undefined;
    });
    const computer = await network.client().computers.create({
      name: "api-dev",
      network: "restricted-egress",
      allow: ["dns", "tcp:443:pypi.org"],
    });
    await computer.update({
      network: "restricted-egress",
      allow: ["dns", "tcp:443:registry.npmjs.org"],
    });
    await computer.update({ network: "restricted-egress", allow: [] });
    expect(sent).toEqual([
      {
        name: "api-dev",
        subnet: "550000000002",
        spec: {
          execution: {
            network: {
              class: "restricted-egress",
              egress: {
                allow: ["dns", "tcp:443:pypi.org"],
                denyLocalNetworks: true,
              },
            },
          },
        },
        client: "sdk",
      },
      {
        network: {
          class: "restricted-egress",
          egress: {
            allow: ["dns", "tcp:443:registry.npmjs.org"],
            denyLocalNetworks: true,
          },
        },
        client: "sdk",
      },
      { network: { class: "restricted-egress" }, client: "sdk" },
    ]);
  });

  // Contract: an allow list without its class, or with a malformed rule, is
  // refused by field before any request.
  it("refuses an allow list it cannot state", async () => {
    const network = new FakeNetwork();
    const { computers } = network.client();
    await expect(
      computers.create({ name: "api-dev", allow: ["dns"] }),
    ).rejects.toThrow(/^allow: /u);
    await expect(
      computers.create({
        name: "api-dev",
        network: "internet",
        allow: ["dns"],
      }),
    ).rejects.toThrow(/^allow: /u);
    await expect(
      computers.create({
        name: "api-dev",
        network: "restricted-egress",
        allow: ["tcp:443:192.0.2.10"],
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      computers.create({
        name: "api-dev",
        network: "restricted-egress",
        allow: ["icmp:1:example.com"],
      }),
    ).rejects.toThrow(TypeError);
    expect(network.computerCalls()).toEqual([]);
  });

  // Contract: the snapshot shows what a restricted-egress network allows.
  it("reads the allow list back", async () => {
    const network = new FakeNetwork(() =>
      json({
        computer: computerRecord({
          spec: {
            execution: {
              image: { ref: "ghcr.io/example/toolbox:1.4" },
              network: {
                class: "restricted-egress",
                egress: {
                  allow: ["dns", "tcp:443:pypi.org"],
                  denyLocalNetworks: true,
                },
              },
            },
          },
        }),
      }),
    );
    const computer = await network.client().computers.get("api-dev");
    expect(computer.snapshot.settings).toEqual({
      image: "ghcr.io/example/toolbox:1.4",
      network: "restricted-egress",
      allow: ["dns", "tcp:443:pypi.org"],
    });
    expect(Object.isFrozen(computer.snapshot.settings.allow)).toBe(true);
  });
});

describe("default shells", () => {
  // Contract: a create states the default shell as the settings' shell, an
  // update replaces it or, with null, returns it to the default rule, and
  // a shell that is not a clean absolute path is refused by field before
  // any request.
  it("creates and updates a Computer with its default shell", async () => {
    const sent: unknown[] = [];
    const network = new FakeNetwork((request, body) => {
      if (request.method === "POST" && request.url.pathname === computersPath) {
        sent.push(body);
        return json({ computer: computerRecord() }, 201);
      }
      if (request.method === "PATCH" && request.url.pathname === byId) {
        sent.push(body);
        return json({ computer: computerRecord() });
      }
      return undefined;
    });
    const { computers } = network.client();
    const computer = await computers.create({
      name: "api-dev",
      shell: "/usr/bin/zsh",
    });
    await computer.update({ shell: "/bin/bash" });
    await computer.update({ shell: null });
    expect(sent).toEqual([
      {
        name: "api-dev",
        subnet: "550000000002",
        spec: { execution: { shell: "/usr/bin/zsh" } },
        client: "sdk",
      },
      { shell: "/bin/bash", client: "sdk" },
      { shell: null, client: "sdk" },
    ]);
    await expect(
      computers.create({ name: "api-dev", shell: "zsh" }),
    ).rejects.toThrow("shell: must be a clean absolute POSIX path");
    await expect(computer.update({ shell: "" })).rejects.toThrow(
      /^computer update: shell: must not be empty/u,
    );
    await expect(computer.update({ shell: "/bin/zsh\n" })).rejects.toThrow(
      "computer update: shell: contains forbidden characters",
    );
    expect(sent).toHaveLength(3);
  });

  // Contract: the snapshot carries the default shell as stated, in the
  // settings and in the effective settings alike, with no default filled
  // in, and the shells the image held when it last started, in order; a
  // Computer that has not started reports none.
  it("reads the default shell and the image's shells", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === `${computersPath}/api-dev`
        ? json({
            computer: computerRecord({
              spec: { execution: { shell: "/usr/bin/zsh" } },
              executionSettings: {
                revision: 1,
                pending: false,
                effective: { shell: "/usr/bin/zsh" },
                shells: [
                  { name: "sh", path: "/bin/sh" },
                  { name: "bash", path: "/bin/bash" },
                  { name: "zsh", path: "/usr/bin/zsh" },
                ],
              },
            }),
          })
        : json({ computer: computerRecord() }),
    );
    const { computers } = network.client();
    const computer = await computers.get("api-dev");
    expect(computer.snapshot.settings).toEqual({ shell: "/usr/bin/zsh" });
    expect(computer.snapshot.effectiveSettings).toEqual({
      shell: "/usr/bin/zsh",
    });
    expect(computer.snapshot.shells).toEqual([
      { name: "sh", path: "/bin/sh" },
      { name: "bash", path: "/bin/bash" },
      { name: "zsh", path: "/usr/bin/zsh" },
    ]);
    expect(Object.isFrozen(computer.snapshot.shells)).toBe(true);
    expect(Object.isFrozen(computer.snapshot.shells?.[0])).toBe(true);
    const fresh = await computers.get("tools");
    expect(fresh.snapshot.settings.shell).toBeUndefined();
    expect(fresh.snapshot).not.toHaveProperty("shells");
  });

  // Contract: the effective settings state the size by the name IDYL reports,
  // with its CPU, memory and disk; settings as stated keep the name alone.
  it("reads the size, limits and disk IDYL reports", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === `${computersPath}/api-dev`
        ? json({
            computer: computerRecord({
              spec: { execution: { size: "small" } },
              executionSettings: {
                revision: 1,
                pending: false,
                effective: {
                  size: "small",
                  sizeLabel: "Small",
                  cpu: "2",
                  memory: "4Gi",
                  disk: "20Gi",
                },
              },
            }),
          })
        : undefined,
    );
    const computer = await network.client().computers.get("api-dev");
    expect(computer.snapshot.settings).toEqual({ size: "small" });
    expect(computer.snapshot.effectiveSettings).toEqual({
      size: "small",
      sizeLabel: "Small",
      cpu: "2",
      memory: "4Gi",
      disk: "20Gi",
    });
    expect(computer.snapshot).not.toHaveProperty("headroom");
    expect(computer.snapshot).not.toHaveProperty("size");
  });

  // Contract: the snapshot carries the largest size the Computer can run
  // at as IDYL reports it, and none while IDYL reports none.
  it("reads the largest size the Computer can run at", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === `${computersPath}/api-dev`
        ? json({
            computer: computerRecord({
              executionSettings: {
                revision: 1,
                pending: false,
                effective: {},
                largestSize: "medium",
              },
            }),
          })
        : json({ computer: computerRecord() }),
    );
    const { computers } = network.client();
    const computer = await computers.get("api-dev");
    expect(computer.snapshot.largestSize).toBe("medium");
    const fresh = await computers.get("tools");
    expect(fresh.snapshot).not.toHaveProperty("largestSize");
  });
});

describe("Computer handles", () => {
  // Contract: the snapshot is the product's view of the served Computer.
  // Contract: a snapshot says whether the image a Computer last started on
  // holds a desktop, and says it does not where the platform says nothing.
  it.each([
    ["absent", undefined, false],
    ["false", false, false],
    ["true", true, true],
  ])("reads a desktop that is %s", async (_name, desktop, expected) => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === `${computersPath}/api-dev`
        ? json({
            computer: computerRecord({
              executionSettings: {
                revision: 1,
                pending: false,
                effective: {
                  image: { idyl: "ubuntu-26.04-machine" },
                  cpu: "1",
                  memory: "2Gi",
                },
                ...(desktop === undefined ? {} : { desktop }),
              },
            }),
          })
        : undefined,
    );
    const computer = await network.client().computers.get("api-dev");
    expect(computer.snapshot.desktop).toBe(expected);
  });

  it("reads a snapshot", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === `${computersPath}/api-dev`
        ? json({
            computer: computerRecord({
              spec: {
                idleTimeout: "300s",
                saveQuiet: "10s",
                execution: {
                  image: { idyl: "ubuntu-24.04" },
                  variables: [{ name: "A", value: "1" }],
                },
              },
              executionSettings: {
                revision: 2,
                pending: true,
                effective: {
                  image: { idyl: "ubuntu-24.04" },
                  cpu: "1",
                  memory: "2Gi",
                  network: { class: "internet" },
                  variables: [{ name: "A", value: "1" }],
                },
              },
              status: { fork: { state: "copying", copied: 1, total: 4 } },
            }),
          })
        : undefined,
    );
    const computer = await network.client().computers.get("api-dev");
    expect(computer.snapshot).toEqual({
      id: ID,
      name: "api-dev",
      phase: "active",
      execution: "dormant",
      version: 3,
      settings: { image: "ubuntu-24.04", env: { A: "1" } },
      effectiveSettings: {
        image: "ubuntu-24.04",
        cpu: "1",
        memory: "2Gi",
        network: "internet",
        env: { A: "1" },
      },
      settingsPending: true,
      desktop: false,
      idleTimeout: "300s",
      autoSave: true,
      saveQuiet: "10s",
      fork: { state: "copying", copied: 1, total: 4 },
      createdAt: "2026-01-02T03:04:05Z",
      updatedAt: "2026-01-02T04:05:06Z",
    });
    expect(Object.isFrozen(computer.snapshot)).toBe(true);
    expect(JSON.stringify(computer.snapshot)).not.toMatch(/subnet/iu);
  });

  // Contract: a handle is only ever made by the package.
  it("cannot be constructed", () => {
    expect(() => new (Computer as unknown as new () => Computer)()).toThrow(
      TypeError,
    );
  });

  // Contract: a Computer of another Namespace or Account is never handed
  // back.
  it("refuses a Computer of another namespace", async () => {
    const network = new FakeNetwork(() =>
      json({ computer: computerRecord({ namespace: "other" }) }),
    );
    const error = await rejection(network.client().computers.get("api-dev"));
    expect(error).toBeInstanceOf(TransportError);
    expect((error as TransportError).code).toBe("invalid_response");
  });

  // Contract: update addresses the Computer by its ID, field by field, and
  // returns a handle with the new snapshot.
  it("updates by ID", async () => {
    let sent: unknown;
    const network = new FakeNetwork((request, body) => {
      if (request.url.pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.method === "PATCH" && request.url.pathname === byId) {
        sent = body;
        return json({ computer: computerRecord({ headVersion: 4 }) });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    const updated = await computer.update({
      memory: "8Gi",
      cpu: null,
      env: { NODE_ENV: "test", OLD: null },
      autoSave: true,
    });
    expect(updated.snapshot.version).toBe(4);
    expect(computer.snapshot.version).toBe(3);
    expect(sent).toEqual({
      autoSave: true,
      cpu: null,
      memory: "8Gi",
      setVariables: [{ name: "NODE_ENV", value: "test" }],
      removeVariables: ["OLD"],
      client: "sdk",
    });
    await expect(computer.update({})).rejects.toThrow("update states no field");
  });

  // Contract: a rename is an update that states a name. It addresses the
  // Computer by its ID, so the handle keeps reaching it across the rename,
  // writes only the name, and returns a handle under the new name; a name in
  // the form of a Computer ID, or a blank one, is refused before any request.
  it("renames by ID", async () => {
    const requests: string[] = [];
    let sent: unknown;
    const network = new FakeNetwork((request, body) => {
      requests.push(`${request.method} ${request.url.pathname}`);
      if (request.url.pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.method === "PATCH" && request.url.pathname === byId) {
        sent = body;
        return json({ computer: computerRecord({ name: "ledger" }) });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    const renamed = await computer.update({ name: "ledger" });
    expect(sent).toEqual({ name: "ledger", client: "sdk" });
    expect(renamed.name).toBe("ledger");
    expect(renamed.id).toBe(computer.id);
    expect(computer.name).toBe("api-dev");
    await expect(computer.update({ name: ID })).rejects.toThrow(
      "computer name must not be in the form of a computer ID",
    );
    await expect(computer.update({ name: " " })).rejects.toThrow(
      "computer name is required",
    );
    expect(requests).toEqual([`GET ${computersPath}/api-dev`, `PATCH ${byId}`]);
  });

  // Contract: History shows a rename with the names before and after and
  // who renamed the Computer; the entry owns no version.
  it("shows a rename in history", async () => {
    const network = new FakeNetwork((request) => {
      if (request.url.pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.url.pathname === `${byId}/journal`) {
        return json({
          items: [
            {
              id: ENTRY,
              seq: 4,
              kind: "rename",
              admittedAt: "2026-01-02T03:04:05Z",
              creator: "owner@example.com",
              rename: { from: "api", to: "api-dev" },
            },
          ],
          totalCount: 1,
        });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    const entries = [];
    for await (const entry of computer.history()) entries.push(entry);
    expect(entries).toEqual([
      {
        id: ENTRY,
        kind: "rename",
        admittedAt: "2026-01-02T03:04:05Z",
        creator: "owner@example.com",
        rename: { from: "api", to: "api-dev" },
      },
    ]);
  });

  // Contract: History shows a sleep that discarded unsaved changes with its
  // sleep detail; a sleep that saved first carries none.
  it("shows a sleep that discarded unsaved changes in history", async () => {
    const network = new FakeNetwork((request) => {
      if (request.url.pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.url.pathname === `${byId}/journal`) {
        return json({
          items: [
            {
              id: ENTRY,
              seq: 5,
              kind: "sleep",
              admittedAt: "2026-01-02T03:04:05Z",
              creator: "owner@example.com",
              client: "console",
              sleep: { discardedUnsavedChanges: true },
            },
          ],
          totalCount: 1,
        });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    const entries = [];
    for await (const entry of computer.history()) entries.push(entry);
    expect(entries).toEqual([
      {
        id: ENTRY,
        kind: "sleep",
        admittedAt: "2026-01-02T03:04:05Z",
        creator: "owner@example.com",
        client: "console",
        sleep: { discardedUnsavedChanges: true },
      },
    ]);
  });

  // Contract: History names the kind of client whose request caused each
  // entry, read from the entry, else from its settings change; an entry
  // recorded with none carries none.
  it("shows the client of each entry in history", async () => {
    const network = new FakeNetwork((request) => {
      if (request.url.pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.url.pathname === `${byId}/journal`) {
        return json({
          items: [
            {
              id: "01954e20-7540-7ec4-93ec-14f783e6ab3b",
              seq: 6,
              kind: "wake",
              admittedAt: "2026-01-02T03:05:41Z",
              creator: "owner@example.com",
              client: "cli",
            },
            {
              id: ENTRY,
              seq: 5,
              kind: "execution-settings",
              admittedAt: "2026-01-02T03:04:05Z",
              creator: "owner@example.com",
              executionSettings: {
                cause: "settings",
                settings: { shell: "/bin/sh" },
                revision: 2,
                changed: ["shell"],
                creator: "owner@example.com",
                client: "console",
              },
            },
            {
              id: OPERATION,
              seq: 4,
              kind: "rename",
              admittedAt: "2026-01-02T03:04:00Z",
              creator: "owner@example.com",
              rename: { from: "api", to: "api-dev" },
            },
          ],
          totalCount: 3,
        });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    const entries = [];
    for await (const entry of computer.history()) entries.push(entry);
    expect(entries.map((entry) => entry.client)).toEqual([
      "cli",
      "console",
      undefined,
    ]);
    expect(entries[1]?.settings).toEqual({ shell: "/bin/sh" });
  });

  // Contract: an entry of a kind the package shows no detail for, such as a
  // `cell` entry, reads as its kind, identity, time and client, and carries
  // none of its detail.
  it("shows a cell entry in history by its kind alone", async () => {
    const entry = JSON.parse(
      readFileSync(
        new URL(
          "./conformance/fixtures/api/testdata/golden/computer-journal.cell-full.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { readonly id: string; readonly admittedAt: string };
    const network = new FakeNetwork((request) => {
      if (request.url.pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.url.pathname === `${byId}/journal`) {
        return json({ items: [entry], totalCount: 1 });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    const entries = [];
    for await (const read of computer.history()) entries.push(read);
    expect(entries).toEqual([
      {
        id: entry.id,
        kind: "cell",
        admittedAt: entry.admittedAt,
        client: "cli",
      },
    ]);
  });

  // Contract: an image patch reads as IDYL's own entry naming the catalog
  // image and the patch levels it moved between, with no creator or client.
  it("shows an image patch in history", async () => {
    const patch = JSON.parse(
      readFileSync(
        new URL(
          "./conformance/fixtures/api/testdata/golden/computer-journal.execution-settings-image-patch.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { readonly id: string };
    const network = new FakeNetwork((request) => {
      if (request.url.pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.url.pathname === `${byId}/journal`) {
        return json({ items: [patch], totalCount: 1 });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    const entries = [];
    for await (const entry of computer.history()) entries.push(entry);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.imagePatch).toEqual({
      image: "python-3.12-ubuntu-24.04",
      from: "2026.01.01",
      to: "2026.01.02.2",
    });
    expect(entries[0]?.creator).toBeUndefined();
    expect(entries[0]?.client).toBeUndefined();
  });

  // Contract: delete addresses the ID, and with `wait` reads it back until
  // it is gone.
  it("deletes and waits until gone", async () => {
    let reads = 0;
    const network = new FakeNetwork((request) => {
      if (request.url.pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.url.pathname !== byId) return undefined;
      if (request.method === "DELETE") {
        return json({ accepted: true, deletedAt: "2026-01-02T05:00:00Z" }, 202);
      }
      reads += 1;
      return reads === 1
        ? json({ computer: computerRecord({ phase: "terminating" }) })
        : errorResponse(404, "not_found", "computer not found");
    });
    const computer = await network.client().computers.get("api-dev");
    await computer.delete({ wait: true });
    expect(network.computerCalls().slice(1)).toEqual([
      `DELETE ${byId}`,
      `GET ${byId}`,
      `GET ${byId}`,
    ]);
  });
});

describe("idyl.computers listing and images", () => {
  // Contract: list walks every page by the position the last page
  // returned, passed back unchanged, and yields a handle for each Computer.
  it("lists every page by its continue position", async () => {
    const network = new FakeNetwork((request) => {
      if (request.url.pathname !== computersPath) return undefined;
      return request.url.searchParams.get("continue") === null
        ? json({
            items: [computerRecord({ name: "a" })],
            totalCount: 2,
            continue: "opaque/position+1",
          })
        : json({ items: [computerRecord({ name: "b" })] });
    });
    const names: string[] = [];
    for await (const computer of network.client().computers.list()) {
      expect(computer).toBeInstanceOf(Computer);
      names.push(computer.name);
    }
    expect(names).toEqual(["a", "b"]);
    const sent = network.computerRequests().map((request) => request.url);
    expect(sent.map((url) => url.searchParams.get("continue"))).toEqual([
      null,
      "opaque/position+1",
    ]);
    expect(sent.every((url) => !url.searchParams.has("offset"))).toBe(true);
  });

  // Contract: listPage sends the stated page size and position; the first
  // page carries the count up to 1,000 and whether the list holds more.
  it("reads one page with its bounded count", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === computersPath
        ? json({
            items: [computerRecord({ name: "a" })],
            totalCount: 1000,
            totalCountIsLowerBound: true,
            continue: "next",
          })
        : undefined,
    );
    const page = await network.client().computers.listPage({ limit: 100 });
    expect(page.items.map((computer) => computer.name)).toEqual(["a"]);
    expect(page.totalCount).toBe(1000);
    expect(page.totalCountIsLowerBound).toBe(true);
    expect(page.continue).toBe("next");
    expect(network.computerRequests()[0]?.url.searchParams.get("limit")).toBe(
      "100",
    );
  });

  // Contract: a later page carries no count, and a page under the bound
  // carries no lower-bound flag.
  it("reads no count from a later page", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === computersPath
        ? json({ items: [computerRecord({ name: "b" })] })
        : undefined,
    );
    const page = await network
      .client()
      .computers.listPage({ continue: "next" });
    expect(page.totalCount).toBeUndefined();
    expect(page.totalCountIsLowerBound).toBeUndefined();
    expect(page.continue).toBeUndefined();
  });

  // Contract: a refusal for listing too fast carries its code and the wait
  // its details state when the response exposes no Retry-After.
  it("surfaces a rate-limit refusal with its wait", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === computersPath
        ? json(
            {
              error: "too many requests",
              code: ERROR_CODE_RATE_LIMITED,
              details: { retryAfterSeconds: 3 },
            },
            429,
          )
        : undefined,
    );
    const error: unknown = await network
      .client()
      .computers.listPage()
      .catch((caught: unknown) => caught);
    expect(isApiCode(error, ERROR_CODE_RATE_LIMITED)).toBe(true);
    expect((error as ApiError).status).toBe(429);
    expect((error as ApiError).retryAfterMs).toBe(3000);
  });

  // Contract: a listed Computer of another Account is never handed back;
  // its page rejects as a get of it would.
  it("refuses a listed Computer of another account", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === computersPath
        ? json({
            items: [
              computerRecord({ name: "own" }),
              computerRecord({ name: "other", accountId: "550000000009" }),
            ],
            totalCount: 2,
          })
        : undefined,
    );
    await expect(network.client().computers.listPage()).rejects.toThrow(
      new TransportError(
        "invalid_response",
        "computer response names a different account or namespace",
      ),
    );
  });

  // Contract: the catalogue carries what a caller chooses by, and not the
  // registry location an image is pulled from.
  it("reads the image catalogue", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname.endsWith("/computer-images")
        ? json({
            items: [
              {
                name: "ubuntu-24.04",
                displayName: "Ubuntu 24.04 LTS",
                os: { name: "ubuntu", version: "24.04" },
                gpu: false,
                image: "registry.example.com/ubuntu@sha256:00",
                patch: "2026.01.02",
                default: true,
              },
            ],
            totalCount: 1,
          })
        : undefined,
    );
    expect(await network.client().computers.images()).toEqual([
      {
        name: "ubuntu-24.04",
        displayName: "Ubuntu 24.04 LTS",
        os: { name: "ubuntu", version: "24.04" },
        gpu: false,
        desktop: false,
        patch: "2026.01.02",
        default: true,
      },
    ]);
    expect(network.computerCalls()).toEqual([
      `GET /v1/accounts/550000000001/subnets/550000000002/computer-images`,
    ]);
  });

  // Contract: an image carries the isolation class the catalogue states for
  // it, whatever that is, and none when the catalogue states none.
  it("reports an image's isolation class as stated", async () => {
    const image = {
      displayName: "Ubuntu 26.04 LTS",
      os: { name: "ubuntu", version: "26.04" },
      gpu: false,
      image: "registry.example.com/ubuntu@sha256:00",
      patch: "2026.11.01",
      default: false,
    };
    const network = new FakeNetwork((request) =>
      request.url.pathname.endsWith("/computer-images")
        ? json({
            items: [
              { ...image, name: "ubuntu-26.04-machine", isolation: "vm" },
              { ...image, name: "ubuntu-later", isolation: "later-class" },
              { ...image, name: "ubuntu-unstated" },
            ],
            totalCount: 3,
          })
        : undefined,
    );
    const images = await network.client().computers.images();
    expect(images.map((each) => each.isolation)).toEqual([
      "vm",
      "later-class",
      undefined,
    ]);
    expect(images[2]).not.toHaveProperty("isolation");
  });
});

describe("saved state", () => {
  function savedState(restart = false): FakeNetwork {
    let commitReads = 0;
    return new FakeNetwork((request, body) => {
      const { pathname } = request.url;
      if (pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (pathname === `${byId}/commits` && request.method === "POST") {
        expect(body).toEqual({ client: "sdk" });
        return json({ id: OPERATION, state: "pending" }, 202);
      }
      if (pathname === `${byId}/commits/${OPERATION}`) {
        commitReads += 1;
        return json(
          commitReads === 1
            ? { id: OPERATION, state: "pending" }
            : { id: OPERATION, state: "saved", version: 5 },
        );
      }
      if (pathname === `${byId}/restores` && request.method === "POST") {
        expect(body).toEqual({ from: "release", client: "sdk" });
        return json({ id: OPERATION, state: "pending" }, 202);
      }
      if (pathname === `${byId}/restores/${OPERATION}`) {
        return json({
          id: OPERATION,
          state: "published",
          version: 6,
          ...(restart ? { restart: true } : {}),
        });
      }
      if (pathname === `${byId}/versions`) {
        return json({
          items: [
            {
              number: 1,
              name: "release",
              createdAt: "2026-01-02T03:04:05Z",
              origin: "commit",
              entry: ENTRY,
              parent: 0,
              logicalBytes: 123,
            },
          ],
          totalCount: 1,
        });
      }
      if (pathname === `${byId}/versions/1` && request.method === "PATCH") {
        return json({
          number: 1,
          name: (body as { name: string }).name,
          createdAt: "2026-01-02T03:04:05Z",
          origin: "commit",
          logicalBytes: 123,
        });
      }
      if (pathname === `${byId}/journal`) {
        return json({
          items: [
            {
              id: ENTRY,
              seq: 2,
              kind: "save",
              admittedAt: "2026-01-02T03:04:05Z",
              version: 1,
              creator: "owner@example.com",
              save: { trigger: "request" },
            },
          ],
          totalCount: 1,
        });
      }
      return undefined;
    });
  }

  // Contract: save waits for the outcome; restore waits for publication.
  it("saves and restores", async () => {
    const network = savedState();
    const computer = await network.client().computers.get("api-dev");
    expect(await computer.save()).toEqual({ state: "saved", version: 5 });
    expect(await computer.restore("release")).toEqual({
      state: "published",
      version: 6,
    });
    await expect(computer.restore(-1)).rejects.toThrow(TypeError);
    await expect(computer.restore(" ")).rejects.toThrow(TypeError);
  });

  // Contract: a restore that put the running Computer to sleep says so in
  // its result, from the restore record the wait already read, with no
  // further request.
  it("reports a restore that put the Computer to sleep", async () => {
    const network = savedState(true);
    const computer = await network.client().computers.get("api-dev");
    const before = network.plane.requests.length;
    expect(await computer.restore("release")).toEqual({
      state: "published",
      version: 6,
      restart: true,
    });
    expect(
      network.plane.requests
        .slice(before)
        .filter((request) => request.url.pathname.startsWith(byId))
        .map((request) => `${request.method} ${request.url.pathname}`),
    ).toEqual([`POST ${byId}/restores`, `GET ${byId}/restores/${OPERATION}`]);
  });

  // Contract: a save refused for size rejects with its reason as both the
  // code and the detail; a save that fails for any other reason carries no
  // code.
  it("rejects a save refused for size with its reason as the code", async () => {
    for (const [reason, coded] of [
      [SAVE_REASON_ACCOUNT_STORAGE_LIMIT, true],
      [SAVE_REASON_COMPUTER_SIZE, true],
      [SAVE_REASON_NAME_LIMIT, true],
      ["node-disk-failed", false],
    ] as const) {
      const network = new FakeNetwork((request) => {
        const { pathname } = request.url;
        if (pathname === `${computersPath}/api-dev`) {
          return json({ computer: computerRecord() });
        }
        if (pathname === `${byId}/commits` && request.method === "POST") {
          return json({ id: OPERATION, state: "failed", reason }, 202);
        }
        return undefined;
      });
      const computer = await network.client().computers.get("api-dev");
      const error = await computer.save().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 409, detail: reason });
      expect(isApiCode(error, reason)).toBe(coded);
    }
  });

  // Contract: history and versions are read newest first, as the
  // product's own views.
  it("reads history and versions", async () => {
    const network = savedState();
    const computer = await network.client().computers.get("api-dev");
    const entries = [];
    for await (const entry of computer.history()) entries.push(entry);
    expect(entries).toEqual([
      {
        id: ENTRY,
        kind: "save",
        admittedAt: "2026-01-02T03:04:05Z",
        version: 1,
        creator: "owner@example.com",
        save: { trigger: "request" },
      },
    ]);
    const versions = [];
    for await (const version of computer.versions()) versions.push(version);
    expect(versions).toEqual([
      {
        number: 1,
        name: "release",
        createdAt: "2026-01-02T03:04:05Z",
        origin: "commit",
        entry: ENTRY,
        parent: 0,
        bytes: 123,
      },
    ]);
    expect((await computer.nameVersion(1, "stable")).name).toBe("stable");
    await expect(computer.nameVersion(-1, "x")).rejects.toThrow(TypeError);
  });
});

describe("Computer.versionsPage", () => {
  // Contract: the versions list of a running Computer whose saves fail says
  // since when and why, on every page and beside its versions. A reason this
  // package does not name is carried, a member it does not know is dropped,
  // and a list without `saving` is a Computer whose saves do not fail. One
  // request answers all of it.
  it.each([
    { saving: undefined, read: undefined },
    { saving: null, read: undefined },
    {
      saving: { failingSince: "2026-01-02T03:04:05Z", reason: "name-limit" },
      read: { failingSince: "2026-01-02T03:04:05Z", reason: "name-limit" },
    },
    {
      saving: {
        failingSince: "2026-01-02T03:04:05Z",
        reason: "a-later-reason",
        later: true,
      },
      read: { failingSince: "2026-01-02T03:04:05Z", reason: "a-later-reason" },
    },
  ])("says whether the saves fail: $saving", async ({ saving, read }) => {
    const network = new FakeNetwork(({ url: { pathname } }) =>
      pathname === `${byId}/versions`
        ? json({
            items: [
              {
                number: 4,
                createdAt: "2026-01-02T01:04:05Z",
                origin: "commit",
                logicalBytes: 0,
              },
            ],
            totalCount: 5,
            continue: "following",
            ...(saving === undefined ? {} : { saving }),
          })
        : json({ computer: computerRecord() }),
    );
    const computer = await network.client().computers.get("api-dev");
    const page = await computer.versionsPage({ limit: 1 });
    expect(page).toEqual({
      items: [
        {
          number: 4,
          createdAt: "2026-01-02T01:04:05Z",
          origin: "commit",
          bytes: 0,
        },
      ],
      continue: "following",
      ...(read === undefined ? {} : { saving: read }),
    });
    expect("saving" in page).toBe(read !== undefined);
    expect(Object.isFrozen(page) && Object.isFrozen(page.saving)).toBe(true);
    expect(
      network.computerCalls().filter((call) => call.includes("/versions")),
    ).toEqual([`GET ${byId}/versions?limit=1`]);
  });
});

describe("Computer.fork", () => {
  // Contract: a fork creates a Computer from an entry of this one's
  // history and resolves once its copy has finished.
  it("forks from an entry and waits for the copy", async () => {
    let sent: unknown;
    let reads = 0;
    const forkId = "01954e20-7540-7ec4-93ec-14f783e6ab99";
    const network = new FakeNetwork((request, body) => {
      const { pathname } = request.url;
      if (pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (pathname === computersPath && request.method === "POST") {
        sent = body;
        return json(
          {
            computer: computerRecord({
              id: forkId,
              name: "api-dev-2",
              status: { fork: { state: "copying", copied: 0, total: 2 } },
            }),
          },
          201,
        );
      }
      if (pathname === `${computersPath}/by-id/${forkId}`) {
        reads += 1;
        return json({
          computer: computerRecord({
            id: forkId,
            name: "api-dev-2",
            status: { fork: { state: "done", copied: 2, total: 2 } },
          }),
        });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    const fork = await computer.fork({ name: "api-dev-2", from: ENTRY });
    expect(fork.id).toBe(forkId);
    expect(fork.snapshot.fork?.state).toBe("done");
    expect(reads).toBe(1);
    expect(sent).toEqual({
      name: "api-dev-2",
      subnet: "550000000002",
      forkOf: { source: { computer: ID }, entry: ENTRY },
    });
  });

  // Contract: a stated `from` with nothing in it, as for a record that holds
  // no entry, is refused before any request: it never forks from somewhere else.
  it("refuses a stated from that names nothing", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === `${computersPath}/api-dev`
        ? json({ computer: computerRecord() })
        : undefined,
    );
    const computer = await network.client().computers.get("api-dev");
    const calls = network.computerCalls().length;
    await expect(
      computer.fork({ name: "x", from: undefined as unknown as string }),
    ).rejects.toThrow(TypeError);
    await expect(computer.fork({ name: "x", from: "" })).rejects.toThrow(
      TypeError,
    );
    await expect(computer.fork({ name: "x", from: -1 })).rejects.toThrow(
      TypeError,
    );
    expect(network.computerCalls()).toHaveLength(calls);
  });

  /** A network whose Computer forks at once, recording what the fork named. */
  function forking(versions: unknown): {
    readonly network: FakeNetwork;
    readonly sent: () => unknown;
  } {
    const forkId = "01954e20-7540-7ec4-93ec-14f783e6ab99";
    let sent: unknown;
    const network = new FakeNetwork((request, body) => {
      const { pathname } = request.url;
      if (pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.method === "POST" && pathname === computersPath) {
        sent = body;
        return json(
          {
            computer: computerRecord({
              id: forkId,
              status: { fork: { state: "done", copied: 2, total: 2 } },
            }),
          },
          201,
        );
      }
      if (pathname.startsWith(`${byId}/versions`)) {
        const answer = (versions as (path: string) => unknown)(pathname);
        return answer === undefined
          ? errorResponse(404, "VERSION_NOT_FOUND", "no such version")
          : json(answer);
      }
      return undefined;
    });
    return { network, sent: () => sent };
  }

  const version = (number: number, name?: string): unknown => ({
    number,
    ...(name === undefined ? {} : { name }),
    createdAt: "2026-01-01T00:00:00Z",
    origin: "commit",
    entry: ENTRY,
    logicalBytes: 1,
  });

  // Contract: a fork saves its whole system. A caller without types that asks
  // for anything else is refused before a request.
  it("refuses a fork that saves only /workspace", async () => {
    const { network } = forking(() => version(3));
    const computer = await network.client().computers.get("api-dev");
    const before = network.plane.requests.length;
    // @ts-expect-error a fork takes no workspaceOnly
    const refused = computer.fork({ name: "api-dev-2", workspaceOnly: true });
    await expect(refused).rejects.toThrow(
      new TypeError("workspaceOnly: a Computer saves its whole system"),
    );
    expect(network.plane.requests).toHaveLength(before);
  });

  // Contract: a fork with no `from` starts at the newest saved version, by the
  // history entry that owns it.
  it("forks from the newest saved version by default", async () => {
    const { network, sent } = forking(() => ({
      items: [version(3)],
      totalCount: 1,
    }));
    const computer = await network.client().computers.get("api-dev");
    await computer.fork({ name: "api-dev-2" });
    expect(sent()).toMatchObject({
      forkOf: { source: { computer: ID }, entry: ENTRY },
    });
    expect(
      network.computerCalls().filter((call) => call.includes("/versions")),
    ).toEqual([`GET ${byId}/versions?limit=1`]);
  });

  // Contract: `from` also takes a saved version, by name or by number, as a
  // restore does.
  it("forks from a saved version by name or number", async () => {
    const { network, sent } = forking(() => version(3, "release"));
    const computer = await network.client().computers.get("api-dev");
    await computer.fork({ name: "api-dev-2", from: "release" });
    await computer.fork({ name: "api-dev-3", from: 3 });
    expect(sent()).toMatchObject({ forkOf: { entry: ENTRY } });
    expect(
      network.computerCalls().filter((call) => call.includes("/versions")),
    ).toEqual([`GET ${byId}/versions/release`, `GET ${byId}/versions/3`]);
  });

  // Contract: a Computer with no saved version has nothing to fork from, and
  // no Computer is created.
  it("refuses a fork with no saved version", async () => {
    const { network, sent } = forking(() => ({ items: [], totalCount: 0 }));
    const computer = await network.client().computers.get("api-dev");
    await expect(computer.fork({ name: "x" })).rejects.toThrow(TypeError);
    expect(sent()).toBeUndefined();
  });
});

describe("Computer.refresh", () => {
  // Contract: a refresh reads the Computer by its stable ID and returns a new
  // handle; the handle it was called on keeps its snapshot.
  it("returns a new handle on the Computer as it is now", async () => {
    let phase = "dormant";
    const network = new FakeNetwork((request) => {
      const { pathname } = request.url;
      if (pathname === `${computersPath}/api-dev` || pathname === byId) {
        return json({ computer: computerRecord({ phase }) });
      }
      return undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    phase = "active";
    const current = await computer.refresh();
    expect(current).not.toBe(computer);
    expect(current.snapshot.phase).toBe("active");
    expect(computer.snapshot.phase).toBe("dormant");
    expect(network.computerCalls()).toContain(`GET ${byId}`);
  });
});

describe("Computer isolation", () => {
  // Contract: no option names an isolation class. A caller without types that
  // asks a create for a Full VM gets one, with nothing sent; any other class,
  // and any change of class, is refused before a request.
  it("takes no isolation class", async () => {
    const sent: unknown[] = [];
    const network = new FakeNetwork((request, body) => {
      if (request.method === "POST" && request.url.pathname === computersPath) {
        sent.push(body);
        return json({ computer: computerRecord() }, 201);
      }
      return undefined;
    });
    const { computers } = network.client();
    const computer = await computers.create({
      name: "api-dev",
      // @ts-expect-error a create takes no isolation class
      isolation: "vm",
    });
    expect(sent).toEqual([
      { name: "api-dev", subnet: "550000000002", client: "sdk" },
    ]);
    const before = network.plane.requests.length;
    await expect(
      // @ts-expect-error a create takes no isolation class
      computers.create({ name: "api-dev", isolation: "later-class" }),
    ).rejects.toThrow(new TypeError("isolation: a Computer is a Full VM"));
    await expect(
      // @ts-expect-error an update takes no isolation class
      computer.update({ size: "medium", isolation: "vm" }),
    ).rejects.toThrow(new TypeError("isolation: it cannot be changed"));
    expect(network.plane.requests).toHaveLength(before);
  });

  // Contract: a Computer's settings carry the isolation class its record
  // states, whatever that is, and none when the record states none.
  it("reports the isolation class as stated", async () => {
    for (const isolation of ["vm", "secure-container", "later-class"]) {
      const network = new FakeNetwork((request) =>
        request.url.pathname === `${computersPath}/api-dev`
          ? json({
              computer: computerRecord({ spec: { execution: { isolation } } }),
            })
          : undefined,
      );
      const computer = await network.client().computers.get("api-dev");
      expect(computer.snapshot.settings.isolation).toBe(isolation);
    }
    const network = new FakeNetwork((request) =>
      request.url.pathname === `${computersPath}/api-dev`
        ? json({ computer: computerRecord() })
        : undefined,
    );
    const computer = await network.client().computers.get("api-dev");
    expect(computer.snapshot.settings).not.toHaveProperty("isolation");
  });
});

describe("Computer.version", () => {
  // Contract: a saved version reads by number or by name, addressed by the
  // Computer's stable ID.
  it("reads one saved version", async () => {
    const network = new FakeNetwork((request) => {
      const { pathname } = request.url;
      if (pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      return pathname === `${byId}/versions/release`
        ? json({
            number: 3,
            name: "release",
            createdAt: "2026-01-01T00:00:00Z",
            origin: "commit",
            entry: ENTRY,
            logicalBytes: 1,
          })
        : undefined;
    });
    const computer = await network.client().computers.get("api-dev");
    await expect(computer.version("release")).resolves.toMatchObject({
      number: 3,
      name: "release",
      entry: ENTRY,
    });
    await expect(computer.version(-1)).rejects.toThrow(TypeError);
  });
});

describe("idyl.computers.connector", () => {
  // Contract: a connector takes the client's network and trust keys, and needs
  // them from one or the other.
  it("takes the network and trust keys from the client", () => {
    const parts = {
      worker: {
        postMessage: () => undefined,
        addEventListener: () => undefined,
      },
      module: {} as WebAssembly.Module,
    };
    const trustKeys = [{ keyId: "key", publicKey: new Uint8Array(32) }];
    const network = new FakeNetwork(() => undefined);
    expect(() => network.client().computers.connector(parts)).toThrow(
      TypeError,
    );
    expect(() =>
      network
        .client({ trustKeys, network: "example.test" })
        .computers.connector(parts),
    ).not.toThrow();
    expect(() =>
      network.client({ trustKeys }).computers.connector(parts),
    ).toThrow("network");
  });

  // Contract: a client for a Network this package pins keys for needs none
  // stated; a client for any other Network still does.
  it("takes the pinned trust keys of idyl.sh", () => {
    const parts = {
      worker: {
        postMessage: () => undefined,
        addEventListener: () => undefined,
      },
      module: {} as WebAssembly.Module,
    };
    const network = new FakeNetwork(() => undefined);
    expect(() =>
      network.client({ network: "idyl.sh" }).computers.connector(parts),
    ).not.toThrow();
    expect(() =>
      network.client({ network: "example.test" }).computers.connector(parts),
    ).toThrow("trustKeys");
  });
});

describe("refusals from the platform", () => {
  // Contract: a refusal is an ApiError carrying its code.
  it("relays the code", async () => {
    const network = new FakeNetwork(() =>
      errorResponse(404, "not_found", "computer not found"),
    );
    const error = await rejection(network.client().computers.get("gone"));
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
  });
});

describe("Computer waits and listings", () => {
  // Contract: an invalid wait is refused before the irreversible request.
  it("judges a delete's wait before deleting", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === `${computersPath}/api-dev`
        ? json({ computer: computerRecord() })
        : undefined,
    );
    const computer = await network.client().computers.get("api-dev");
    await expect(
      computer.delete({ wait: true, timeoutMs: -1 }),
    ).rejects.toThrow(TypeError);
    await expect(
      computer.fork({ name: "x", from: ENTRY, timeoutMs: Number.NaN }),
    ).rejects.toThrow(TypeError);
    expect(
      network.computerCalls().filter((call) => !call.startsWith("GET")),
    ).toEqual([]);
  });

  // Contract: a list hands on when each Computer was last used, and a
  // Computer without the value has no such key.
  it("lists when each Computer was last used", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === computersPath
        ? json({
            items: [
              computerRecord({
                name: "used",
                lastUsedAt: "2026-01-02T05:06:07Z",
              }),
              computerRecord({ name: "unused" }),
            ],
            totalCount: 2,
          })
        : undefined,
    );
    const listed = [];
    for await (const computer of network.client().computers.list()) {
      listed.push(computer.snapshot);
    }
    expect(listed[0]?.lastUsedAt).toBe("2026-01-02T05:06:07Z");
    expect(listed[1]).not.toHaveProperty("lastUsedAt");
  });

  // Contract: one Computer with a value the package cannot spell does not
  // break the listing; the value is shown as served or left out.
  it("lists a Computer with an unfamiliar quantity", async () => {
    const network = new FakeNetwork((request) =>
      request.url.pathname === computersPath
        ? json({
            items: [
              computerRecord({
                spec: { execution: { cpu: "2 cores", memory: "4Gi" } },
              }),
            ],
            totalCount: 1,
          })
        : undefined,
    );
    const listed = [];
    for await (const computer of network.client().computers.list()) {
      listed.push(computer.snapshot.settings);
    }
    expect(listed).toEqual([{ cpu: "2 cores", memory: "4Gi" }]);
  });
});
