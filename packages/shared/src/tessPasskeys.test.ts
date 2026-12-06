import { describe, expect, it } from "vite-plus/test";

import { tessPasskeyRelyingPartyId } from "./tessPasskeys.ts";

describe("tessPasskeyRelyingPartyId", () => {
  it("uses the tailnet-wide registrable suffix for MagicDNS machine names", () => {
    expect(tessPasskeyRelyingPartyId("imac.tail56a61a.ts.net")).toBe("tail56a61a.ts.net");
    expect(tessPasskeyRelyingPartyId("vps.tail56a61a.ts.net.")).toBe("tail56a61a.ts.net");
  });

  it("keeps localhost, addresses, and non-tailnet hostnames narrow", () => {
    for (const host of ["localhost", "127.0.0.1", "example.com", "ts.net"]) {
      expect(tessPasskeyRelyingPartyId(host)).toBe(host);
    }
  });
});
