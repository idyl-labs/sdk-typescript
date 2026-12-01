// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { supportsCacheMode } from "../src/internal/browser.js";

describe("whether fetch takes a cache mode", () => {
  // Contract: the answer is whether the runtime's `Request` carries a
  // `cache` member; a runtime without one, or without `Request`, has none.
  it("is read from Request", () => {
    class WithCache {
      cache(): string {
        return "default";
      }
    }
    class WithoutCache {
      url(): string {
        return "https://example.com";
      }
    }
    expect(supportsCacheMode({ Request: WithCache })).toBe(true);
    expect(supportsCacheMode({ Request: WithoutCache })).toBe(false);
    expect(supportsCacheMode({ Request: () => undefined })).toBe(false);
    expect(supportsCacheMode({})).toBe(false);
  });

  // Contract: Node.js takes a cache mode.
  it("is true in Node.js", () => {
    expect(supportsCacheMode()).toBe(true);
  });
});
