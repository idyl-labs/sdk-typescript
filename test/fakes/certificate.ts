// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

/*
 * A certificate authority and a server certificate made for one test run,
 * so a local TLS server can be trusted without any key material in the
 * repository. Node.js signs but does not build certificates, so the few
 * DER structures an X.509 certificate needs are written here.
 */

import {
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";

/** A test certificate authority and a server certificate it issued. */
export interface TestCertificates {
  /** The authority's certificate, PEM. Trusting it trusts `cert`. */
  readonly ca: string;
  /** The server's certificate, PEM, for `127.0.0.1` and `localhost`. */
  readonly cert: string;
  /** The server's private key, PEM. */
  readonly key: string;
}

/** Makes a fresh authority and a server certificate it signed. */
export function testCertificates(): TestCertificates {
  const authority = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const server = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const authorityName = name("Test Authority");
  const ca = certificate({
    issuer: authorityName,
    subject: authorityName,
    publicKey: authority.publicKey,
    signer: authority.privateKey,
    extensions: [
      // basicConstraints, critical: a certificate authority.
      extension(BASIC_CONSTRAINTS, true, sequence(boolean(true))),
    ],
  });
  const cert = certificate({
    issuer: authorityName,
    subject: name("127.0.0.1"),
    publicKey: server.publicKey,
    signer: authority.privateKey,
    extensions: [
      // subjectAltName: dNSName localhost, iPAddress 127.0.0.1.
      extension(
        SUBJECT_ALT_NAME,
        false,
        sequence(
          tagged(0x82, new TextEncoder().encode("localhost")),
          tagged(0x87, Uint8Array.of(127, 0, 0, 1)),
        ),
      ),
    ],
  });
  return {
    ca: pem("CERTIFICATE", ca),
    cert: pem("CERTIFICATE", cert),
    key: server.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

// Object identifiers, written as their arcs.
const ECDSA_WITH_SHA256 = [1, 2, 840, 10045, 4, 3, 2];
const COMMON_NAME = [2, 5, 4, 3];
const BASIC_CONSTRAINTS = [2, 5, 29, 19];
const SUBJECT_ALT_NAME = [2, 5, 29, 17];

function certificate(fields: {
  readonly issuer: Uint8Array;
  readonly subject: Uint8Array;
  readonly publicKey: KeyObject;
  readonly signer: KeyObject;
  readonly extensions: readonly Uint8Array[];
}): Uint8Array {
  const algorithm = sequence(oid(ECDSA_WITH_SHA256));
  const now = Date.now();
  const serial = randomBytes(8);
  // Positive, and minimal as DER requires: the first byte is neither zero
  // nor above 0x7f.
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x01;
  const tbs = sequence(
    tagged(0xa0, integer(Uint8Array.of(2))),
    integer(serial),
    algorithm,
    fields.issuer,
    sequence(utcTime(now - 3_600_000), utcTime(now + 86_400_000)),
    fields.subject,
    new Uint8Array(fields.publicKey.export({ type: "spki", format: "der" })),
    tagged(0xa3, sequence(...fields.extensions)),
  );
  const signature = sign("sha256", tbs, fields.signer);
  return sequence(tbs, algorithm, bitString(new Uint8Array(signature)));
}

function name(commonName: string): Uint8Array {
  return sequence(
    tagged(
      0x31,
      sequence(
        oid(COMMON_NAME),
        tagged(0x0c, new TextEncoder().encode(commonName)),
      ),
    ),
  );
}

function extension(
  id: readonly number[],
  critical: boolean,
  value: Uint8Array,
): Uint8Array {
  return critical
    ? sequence(oid(id), boolean(true), tagged(0x04, value))
    : sequence(oid(id), tagged(0x04, value));
}

function utcTime(at: number): Uint8Array {
  const text = new Date(at).toISOString().replace(/[-:T]/gu, "").slice(2, 14);
  return tagged(0x17, new TextEncoder().encode(`${text}Z`));
}

function oid(arcs: readonly number[]): Uint8Array {
  const [first = 0, second = 0, ...rest] = arcs;
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const digits = [arc & 0x7f];
    for (let value = arc >>> 7; value > 0; value >>>= 7) {
      digits.unshift((value & 0x7f) | 0x80);
    }
    bytes.push(...digits);
  }
  return tagged(0x06, Uint8Array.from(bytes));
}

function integer(value: Uint8Array): Uint8Array {
  return tagged(0x02, value);
}

function boolean(value: boolean): Uint8Array {
  return tagged(0x01, Uint8Array.of(value ? 0xff : 0));
}

function bitString(value: Uint8Array): Uint8Array {
  return tagged(0x03, concat(Uint8Array.of(0), value));
}

function sequence(...items: readonly Uint8Array[]): Uint8Array {
  return tagged(0x30, concat(...items));
}

function tagged(tag: number, content: Uint8Array): Uint8Array {
  const length = content.byteLength;
  const header =
    length < 0x80
      ? [tag, length]
      : length < 0x100
        ? [tag, 0x81, length]
        : [tag, 0x82, length >> 8, length & 0xff];
  return concat(Uint8Array.from(header), content);
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    parts.reduce((total, part) => total + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function pem(label: string, der: Uint8Array): string {
  const body = Buffer.from(der).toString("base64").replace(/.{64}/gu, "$&\n");
  return `-----BEGIN ${label}-----\n${body.trimEnd()}\n-----END ${label}-----\n`;
}
