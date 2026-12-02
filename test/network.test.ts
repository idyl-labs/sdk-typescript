// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  decodeNetwork,
  encodeNetwork,
  validateNetwork,
} from "../src/api/network.js";

const computerSubnet = "550000000002";

describe("network metadata", () => {
  // Contract: a network names its console by an https origin in its one
  // spelling, or names none, and an empty console is not written.
  it.each([
    "https://console.example.com",
    "https://console.example.com:8443",
    "https://[2001:db8::1]",
  ])("names a console by the origin %s", (console) => {
    const network = decodeNetwork({ computerSubnet, console });
    expect(() => {
      validateNetwork(network);
    }).not.toThrow();
    expect(encodeNetwork(network)).toEqual({ computerSubnet, console });
  });

  it("names no console", () => {
    for (const network of [
      { computerSubnet },
      { computerSubnet, console: "" },
    ]) {
      expect(() => {
        validateNetwork(network);
      }).not.toThrow();
      expect(encodeNetwork(network)).toEqual({ computerSubnet });
    }
  });

  // Contract: any other text is refused, in a fixed sentence that does not
  // repeat the text, so an address built on the origin is the console's.
  it.each([
    "http://console.example.com",
    "https://console.example.com:443",
    "https://console.example.com:",
    "https://console.example.com/",
    "https://console.example.com/computers",
    "https://console.example.com?open=desktop",
    "https://console.example.com#desktop",
    "https://person@console.example.com",
    "https://CONSOLE.example.com",
    "HTTPS://console.example.com",
    " https://console.example.com",
    "console.example.com",
    "javascript:alert(1)",
    "https://",
  ])("refuses the console %j", (console) => {
    expect(() => {
      validateNetwork({ computerSubnet, console });
    }).toThrow(new TypeError("network metadata names an invalid console"));
  });
});
