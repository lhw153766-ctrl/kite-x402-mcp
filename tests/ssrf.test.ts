import assert from "node:assert/strict";
import test from "node:test";
import { assertSafeTargetUrl, isBlockedIpAddress } from "../src/x402/ssrf.js";

test("isBlockedIpAddress blocks non-public IPv4, IPv6, and IPv4-mapped ranges", () => {
  const blocked = [
    "0.0.0.0",
    "10.0.0.5",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.10",
    "224.0.0.1",
    "::",
    "::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "2002:7f00:0001::1",
  ];
  for (const ip of blocked) {
    assert.ok(isBlockedIpAddress(ip), `Expected ${ip} to be blocked`);
  }

  const allowed = ["8.8.8.8", "1.1.1.1", "2001:4860:4860::8888", "2606:4700:4700::1111"];
  for (const ip of allowed) {
    assert.equal(isBlockedIpAddress(ip), null, `Expected ${ip} to be allowed`);
  }
});

test("assertSafeTargetUrl blocks localhost, metadata IPs, and DNS rebinding to private IPs", async () => {
  await assert.rejects(
    () => assertSafeTargetUrl("http://localhost:8080/v1/echo"),
    /loopback hostname/,
  );
  await assert.rejects(
    () => assertSafeTargetUrl("http://169.254.169.254/latest/meta-data/"),
    /metadata IPv4/,
  );
  await assert.rejects(
    () => assertSafeTargetUrl("http://[::ffff:127.0.0.1]:8080/"),
    /IPv4-mapped/,
  );
  await assert.rejects(
    () =>
      assertSafeTargetUrl("https://evil.example/v1/quote", {
        dnsLookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.8", family: 4 },
        ],
      }),
    /private IPv4/,
  );

  const safe = await assertSafeTargetUrl("https://api.example.com/v1/weather", {
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(safe.toString(), "https://api.example.com/v1/weather");

  const loopbackAllowed = await assertSafeTargetUrl("http://127.0.0.1:9000/v1/ok", {
    allowPrivateNetwork: true,
  });
  assert.equal(loopbackAllowed.hostname, "127.0.0.1");
});
