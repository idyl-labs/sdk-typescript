// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SESSION_TRUST_TYPE,
  SessionTrustError,
  TRUST_KEY_TYPE,
  verifySessionTrust,
} from "../src/computer-connection/trust.js";
import type {
  SessionTrustResponse,
  SignedTrustDocument,
  TrustKey,
} from "../src/computer-connection/trust.js";
import { encodeBase64 } from "../src/resource/base64.js";

const enc = new TextEncoder();
const NOW = Date.parse("2026-01-02T03:00:00Z");

/**
 * The message a trust document's signature covers: the digest tag, a
 * newline, the type, a newline, and the raw SHA-256 of the payload.
 */
function digestMessage(type: string, payload: Uint8Array): Uint8Array {
  return new Uint8Array([
    ...enc.encode(`idyl-trust-digest/1\n${type}\n`),
    ...createHash("sha256").update(payload).digest(),
  ]);
}

interface Signer {
  readonly key: TrustKey;
  /** Signs the message a document of `type` with `payload` is verified over. */
  readonly sign: (type: string, payload: Uint8Array) => Promise<string>;
  /** Signs `message` as given. */
  readonly signBytes: (message: Uint8Array) => Promise<string>;
}

async function signer(keyId: string): Promise<Signer> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, [
    "sign",
    "verify",
  ]);
  const raw = new Uint8Array(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  );
  const signBytes = async (message: Uint8Array): Promise<string> =>
    encodeBase64(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "Ed25519" },
          pair.privateKey,
          new Uint8Array(message),
        ),
      ),
    );
  return {
    key: { keyId, publicKey: raw },
    sign: (type, payload) => signBytes(digestMessage(type, payload)),
    signBytes,
  };
}

async function document(
  type: string,
  body: unknown,
  by: readonly Signer[],
): Promise<SignedTrustDocument> {
  const payload = enc.encode(JSON.stringify(body));
  return {
    payload: encodeBase64(payload),
    signatures: await Promise.all(
      by.map(async (s) => ({
        keyId: s.key.keyId,
        signature: await s.sign(type, payload),
      })),
    ),
  };
}

const PEM = `-----BEGIN CERTIFICATE-----\n${encodeBase64(Uint8Array.of(0x30, 1, 2))}\n-----END CERTIFICATE-----\n`;

function bundle(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: SESSION_TRUST_TYPE,
    network: "example.test",
    zone: "zone-a",
    version: 7,
    issuedAt: "2026-01-02T00:00:00Z",
    expiresAt: "2026-01-03T00:00:00Z",
    pod: {
      zone: "zone-a",
      generations: [{ certificateDer: encodeBase64(Uint8Array.of(0x30, 9)) }],
    },
    dataFabric: {
      endpoint: "data.zone-a.zone.example.test:443",
      serverId: "spiffe://zone-a.zone.example.test/fabric/data",
      serverRoots: PEM,
    },
    ...overrides,
  };
}

async function response(
  body: Record<string, unknown>,
  by: readonly Signer[],
  keys: SignedTrustDocument[] = [],
): Promise<SessionTrustResponse> {
  return { bundle: await document(SESSION_TRUST_TYPE, body, by), keys };
}

describe("session trust", () => {
  // Contract: a bundle signed by the pinned key is accepted, its roots and
  // data edge read.
  it("accepts a bundle the pinned key signed", async () => {
    const pinned = await signer("k1");
    const trust = await verifySessionTrust(await response(bundle(), [pinned]), {
      network: "example.test",
      keys: [pinned.key],
      minVersion: 0,
      nowMs: NOW,
    });
    expect(trust.zone).toBe("zone-a");
    expect(trust.version).toBe(7);
    expect(trust.podRoots).toEqual([Uint8Array.of(0x30, 9)]);
    expect(trust.dataFabric.serverRoots).toEqual([Uint8Array.of(0x30, 1, 2)]);
  });

  // Contract: a bundle that names the service sending Computer change
  // events carries its exact SPIFFE ID and roots; one that names none
  // carries no such service, and the client reads on its fallback schedule.
  it("reads the event service a bundle names, and none when it names none", async () => {
    const pinned = await signer("k1");
    const policy = {
      network: "example.test",
      keys: [pinned.key],
      minVersion: 0,
      nowMs: NOW,
    };
    const named = await verifySessionTrust(
      await response(
        bundle({
          computerEvents: {
            serverId: "spiffe://zone-a.zone.example.test/service/computer",
            serverRoots: PEM,
          },
        }),
        [pinned],
      ),
      policy,
    );
    expect(named.computerEvents).toEqual({
      serverId: "spiffe://zone-a.zone.example.test/service/computer",
      serverRoots: [Uint8Array.of(0x30, 1, 2)],
    });
    const none = await verifySessionTrust(
      await response(bundle(), [pinned]),
      policy,
    );
    expect(none.computerEvents).toBeUndefined();
  });

  // Contract: an event service that is not one service of the bundle's own
  // Zone, its trust domain spelt exactly as the bundle spells it, or that
  // names no roots, refuses the bundle.
  it("refuses an event service outside its Zone or without roots", async () => {
    const pinned = await signer("k1");
    const policy = {
      network: "example.test",
      keys: [pinned.key],
      minVersion: 0,
      nowMs: NOW,
    };
    for (const serverId of [
      "spiffe://zone-b.zone.example.test/service/computer",
      "spiffe://Zone-A.zone.example.test/service/computer",
      "spiffe://zone-a.zone.example.test/node/computer",
      "spiffe://zone-a.zone.example.test/service/",
      "spiffe://zone-a.zone.example.test/service/computer/extra",
      "spiffe://zone-a.zone.example.test/service/comp%2Futer",
      "https://zone-a.zone.example.test/service/computer",
    ]) {
      await expect(
        verifySessionTrust(
          await response(
            bundle({ computerEvents: { serverId, serverRoots: PEM } }),
            [pinned],
          ),
          policy,
        ),
      ).rejects.toThrow(SessionTrustError);
    }
    await expect(
      verifySessionTrust(
        await response(
          bundle({
            computerEvents: {
              serverId: "spiffe://zone-a.zone.example.test/service/computer",
              serverRoots: "",
            },
          }),
          [pinned],
        ),
        policy,
      ),
    ).rejects.toThrow(SessionTrustError);
  });

  // Contract: a bundle signed by any other key, or substituted after
  // signing, is refused.
  it("refuses a bundle no trusted key signed", async () => {
    const pinned = await signer("k1");
    const stranger = await signer("k1");
    const policy = {
      network: "example.test",
      keys: [pinned.key],
      minVersion: 0,
      nowMs: NOW,
    };
    await expect(
      verifySessionTrust(await response(bundle(), [stranger]), policy),
    ).rejects.toThrow(SessionTrustError);
    const signed = await response(bundle(), [pinned]);
    const swapped = {
      ...signed,
      bundle: {
        ...signed.bundle,
        payload: encodeBase64(
          enc.encode(JSON.stringify(bundle({ version: 8 }))),
        ),
      },
    };
    await expect(verifySessionTrust(swapped, policy)).rejects.toThrow(
      "not signed by a trusted",
    );
  });

  // Contract: another Network or Zone, a rolled-back version, and a bundle
  // outside its validity are refused with their reasons.
  it("refuses another Network, a rollback and an expired bundle", async () => {
    const pinned = await signer("k1");
    const policy = {
      network: "example.test",
      zone: "zone-a",
      keys: [pinned.key],
      minVersion: 7,
      nowMs: NOW,
    };
    const cases: [Record<string, unknown>, string][] = [
      [
        bundle({ network: "other.test" }),
        "trust document names another network, zone or role",
      ],
      [
        bundle({ zone: "zone-b" }),
        "trust document names another network, zone or role",
      ],
      [
        bundle({ version: 6 }),
        "session trust bundle is older than one already accepted",
      ],
      [bundle({ expiresAt: "2026-01-02T02:00:00Z" }), "outside its validity"],
      [bundle({ pod: { generations: [] } }), "no Pod roots"],
    ];
    for (const [body, reason] of cases) {
      await expect(
        verifySessionTrust(await response(body, [pinned]), policy),
      ).rejects.toThrow(reason);
    }
  });

  // Contract: the browser listener's URL is read when the Zone names one,
  // and a value that is not a wss URL with a path is refused.
  it("reads the browser endpoint and refuses a bad one", async () => {
    const pinned = await signer("k1");
    const policy = {
      network: "example.test",
      keys: [pinned.key],
      minVersion: 0,
      nowMs: NOW,
    };
    const fabric = bundle()["dataFabric"] as Record<string, unknown>;
    const named = await verifySessionTrust(
      await response(
        bundle({
          dataFabric: {
            ...fabric,
            browserEndpoint:
              "wss://edge.zone-a.zone.example.test/hyperplane/fallback/1",
          },
        }),
        [pinned],
      ),
      policy,
    );
    expect(named.dataFabric.browserEndpoint).toBe(
      "wss://edge.zone-a.zone.example.test/hyperplane/fallback/1",
    );
    for (const bad of [
      "https://edge.example.test/x",
      "wss://edge.example.test",
      "wss://edge.example.test/x?y",
      7,
    ]) {
      await expect(
        verifySessionTrust(
          await response(
            bundle({ dataFabric: { ...fabric, browserEndpoint: bad } }),
            [pinned],
          ),
          policy,
        ),
      ).rejects.toThrow("not a wss URL");
    }
  });

  // Contract: a successor key announced by the pinned key, from its
  // notBefore, signs bundles; one announced by a stranger does not.
  it("follows successor keys the pinned key announced", async () => {
    const pinned = await signer("k1");
    const next = await signer("k2");
    const stranger = await signer("k9");
    const statement = (by: Signer, notBefore: string) =>
      document(
        TRUST_KEY_TYPE,
        {
          type: TRUST_KEY_TYPE,
          network: "example.test",
          role: "network-trust",
          keyId: "k2",
          publicKey: encodeBase64(next.key.publicKey),
          notBefore,
        },
        [by],
      );
    const policy = {
      network: "example.test",
      keys: [pinned.key],
      minVersion: 0,
      nowMs: NOW,
    };
    await expect(
      verifySessionTrust(
        await response(
          bundle(),
          [next],
          [await statement(pinned, "2026-01-01T00:00:00Z")],
        ),
        policy,
      ),
    ).resolves.toMatchObject({ version: 7 });
    await expect(
      verifySessionTrust(
        await response(
          bundle(),
          [next],
          [await statement(stranger, "2026-01-01T00:00:00Z")],
        ),
        policy,
      ),
    ).rejects.toThrow(SessionTrustError);
    await expect(
      verifySessionTrust(
        await response(
          bundle(),
          [next],
          [await statement(pinned, "2026-02-01T00:00:00Z")],
        ),
        policy,
      ),
    ).rejects.toThrow(SessionTrustError);
  });
});

describe("session trust signed message", () => {
  const policy = (key: TrustKey) => ({
    network: "example.test",
    keys: [key],
    minVersion: 0,
    nowMs: NOW,
  });

  /** A bundle document over `payload`, signed with `signature`. */
  const signedBundle = (
    payload: Uint8Array,
    signature: string,
  ): SessionTrustResponse => ({
    bundle: {
      payload: encodeBase64(payload),
      signatures: [{ keyId: "k1", signature }],
    },
  });

  // Contract: a signature covers the digest tag, the type and the SHA-256
  // of the payload, and a bundle signed over that message verifies.
  it("verifies a bundle signed over the digest of its payload", async () => {
    const pinned = await signer("k1");
    const payload = enc.encode(JSON.stringify(bundle()));
    const signature = await pinned.signBytes(
      digestMessage(SESSION_TRUST_TYPE, payload),
    );
    await expect(
      verifySessionTrust(signedBundle(payload, signature), policy(pinned.key)),
    ).resolves.toMatchObject({ zone: "zone-a", version: 7 });
  });

  // Contract: a signature over the type, a newline and the payload bytes
  // themselves, rather than their digest, is not a signature of the bundle.
  it("refuses a signature over the payload bytes instead of their digest", async () => {
    const pinned = await signer("k1");
    const payload = enc.encode(JSON.stringify(bundle()));
    const signature = await pinned.signBytes(
      new Uint8Array([...enc.encode(`${SESSION_TRUST_TYPE}\n`), ...payload]),
    );
    await expect(
      verifySessionTrust(signedBundle(payload, signature), policy(pinned.key)),
    ).rejects.toThrow("session trust is not signed by a trusted Network key");
  });

  // Contract: the digest covers every payload byte as received, so one
  // byte changed after signing refuses the bundle.
  it("refuses a bundle with one payload byte changed after signing", async () => {
    const pinned = await signer("k1");
    const payload = enc.encode(JSON.stringify(bundle()));
    const signature = await pinned.sign(SESSION_TRUST_TYPE, payload);
    const changed = new Uint8Array(payload);
    const at =
      new TextDecoder().decode(payload).indexOf('"version":7') +
      '"version":'.length;
    changed[at] = enc.encode("8")[0] ?? 0;
    await expect(
      verifySessionTrust(signedBundle(changed, signature), policy(pinned.key)),
    ).rejects.toThrow("session trust is not signed by a trusted Network key");
  });

  // Contract: the type is part of the signed message, so a signature made
  // for a trust key statement does not verify the same bytes presented as
  // a session trust bundle.
  it("refuses a trust key statement signature presented as a bundle", async () => {
    const pinned = await signer("k1");
    const payload = enc.encode(JSON.stringify(bundle()));
    const signature = await pinned.sign(TRUST_KEY_TYPE, payload);
    await expect(
      verifySessionTrust(signedBundle(payload, signature), policy(pinned.key)),
    ).rejects.toThrow("session trust is not signed by a trusted Network key");
  });

  // Contract: the signed message has one size whatever the payload lists:
  // a bundle with two Pod generations, three data-edge roots and an event
  // service is verified over a 73-byte message.
  it("verifies a bundle with several roots over a 73-byte message", async () => {
    const pinned = await signer("k1");
    const pem = (byte: number) =>
      `-----BEGIN CERTIFICATE-----\n${encodeBase64(Uint8Array.of(0x30, byte))}\n-----END CERTIFICATE-----\n`;
    const fabric = bundle()["dataFabric"] as Record<string, unknown>;
    const payload = enc.encode(
      JSON.stringify(
        bundle({
          pod: {
            zone: "zone-a",
            generations: [
              { certificateDer: encodeBase64(Uint8Array.of(0x30, 9)) },
              { certificateDer: encodeBase64(Uint8Array.of(0x30, 10)) },
            ],
          },
          dataFabric: { ...fabric, serverRoots: pem(1) + pem(2) + pem(3) },
          computerEvents: {
            serverId: "spiffe://zone-a.zone.example.test/service/computer",
            serverRoots: PEM,
          },
        }),
      ),
    );
    const message = digestMessage(SESSION_TRUST_TYPE, payload);
    expect(message.length).toBe(73);
    const trust = await verifySessionTrust(
      signedBundle(payload, await pinned.signBytes(message)),
      policy(pinned.key),
    );
    expect(trust.podRoots).toHaveLength(2);
    expect(trust.dataFabric.serverRoots).toEqual([
      Uint8Array.of(0x30, 1),
      Uint8Array.of(0x30, 2),
      Uint8Array.of(0x30, 3),
    ]);
    expect(trust.computerEvents?.serverId).toBe(
      "spiffe://zone-a.zone.example.test/service/computer",
    );
  });
});
