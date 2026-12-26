import { describe, expect, it } from "vitest";

import {
  cfConnectingIp,
  clientIpFromRequest
} from "@meshrix/foundation/security/trusted-client-ip";

describe("trusted-client-ip cf-connecting-ip support", () => {
  it("trusts validated cf-connecting-ip from configured trusted proxies (including loopback)", () => {
    expect(
      clientIpFromRequest(
        {
          socket: { remoteAddress: "127.0.0.1" },
          headers: { "cf-connecting-ip": "203.0.113.77", "x-forwarded-for": "198.51.100.1" }
        },
        { trustedProxies: "127.0.0.1,::1" }
      )
    ).toBe("203.0.113.77");

    expect(
      clientIpFromRequest(
        {
          socket: { remoteAddress: "::ffff:127.0.0.1" },
          headers: { "cf-connecting-ip": "2001:db8::42" }
        },
        { trustedProxies: "127.0.0.1,::1" }
      )
    ).toBe("2001:db8::42");
  });

  it("trusts validated cf-connecting-ip on loopback when trustCfConnectingIp is explicitly enabled", () => {
    expect(
      clientIpFromRequest(
        {
          socket: { remoteAddress: "127.0.0.1" },
          headers: { "cf-connecting-ip": "203.0.113.88" }
        },
        { trustedProxies: "", trustCfConnectingIp: true }
      )
    ).toBe("203.0.113.88");
  });

  it("ignores cf-connecting-ip from untrusted peers and rejects malformed header values", () => {
    expect(
      clientIpFromRequest(
        {
          socket: { remoteAddress: "198.51.100.9" },
          headers: { "cf-connecting-ip": "203.0.113.1" }
        },
        { trustedProxies: "127.0.0.1,::1", trustCfConnectingIp: true }
      )
    ).toBe("198.51.100.9");

    expect(
      cfConnectingIp({ headers: { "cf-connecting-ip": "203.0.113.1, 203.0.113.2" } })
    ).toBe("");
    expect(
      cfConnectingIp({ headers: { "cf-connecting-ip": "spoofed.invalid" } })
    ).toBe("");

    expect(
      clientIpFromRequest(
        {
          socket: { remoteAddress: "127.0.0.1" },
          headers: { "cf-connecting-ip": "spoofed.invalid", "x-forwarded-for": "198.51.100.12" }
        },
        { trustedProxies: "127.0.0.1,::1" }
      )
    ).toBe("198.51.100.12");
  });
});
