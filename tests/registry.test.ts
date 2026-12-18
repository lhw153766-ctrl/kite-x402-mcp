import assert from "node:assert/strict";
import test from "node:test";
import {
  KiteServiceRegistryClient,
  filterDiscoveredServices,
  parseServiceManifest,
} from "../src/kite/registry.js";

const OFFICIAL_OPEN_METEO_YAML = `schema: 1
name: open-meteo-weather
display_name: Open-Meteo Weather
description: >-
  Current conditions plus hourly and daily forecasts for any latitude/longitude,
  from the free Open-Meteo API, priced per call in USDC.e on the Kite chain.
maintainer:
  github: lienhage
status: draft
network: eip155:2366
pay_to: "0x0000000000000000000000000000000000000000"
upstream:
  name: Open-Meteo
  url: https://open-meteo.com
  requires_api_key: false
  terms_url: https://open-meteo.com/en/terms
source: typescript-express
endpoints:
  - method: GET
    path: /v1/forecast
    summary: Weather forecast for a coordinate; proxies Open-Meteo /v1/forecast.
    price_usd: "0.001"
    example_request:
      query:
        latitude: 52.52
        longitude: 13.41
        date: 2026-12-18
categories: [weather, data]
tags: [weather, forecast, open-meteo, geo]
`;

const TESTNET_SERVICE_YAML = `schema: 1
name: kite-search-demo
display_name: Kite Search Demo
description: >-
  Testnet search service for autonomous AI agents paying with pieUSD on Kite testnet.
maintainer:
  github: lhw153766-ctrl
status: testnet
base_url: https://search.example.com
network: eip155:2368
pay_to: "0x1111111111111111111111111111111111111111"
upstream:
  name: Search Upstream
  url: https://upstream.example.com
endpoints:
  - method: POST
    path: /v1/search
    summary: Execute an agent search query and return structured results.
    price_usd: "0.005"
categories: [search, ai]
tags: [agent, search]
`;

test("parseServiceManifest accepts official open-meteo-weather manifest and preserves YAML 1.2 date strings", () => {
  const result = parseServiceManifest(OFFICIAL_OPEN_METEO_YAML, "open-meteo-weather");
  assert.equal(result.ok, true);
  assert.equal(result.manifest?.name, "open-meteo-weather");
  assert.equal(result.manifest?.network, "eip155:2366");
  assert.equal(
    result.manifest?.endpoints[0]?.example_request?.query?.date,
    "2026-12-18",
  );
});

test("parseServiceManifest rejects directory mismatch and status/network inconsistencies", () => {
  const mismatch = parseServiceManifest(OFFICIAL_OPEN_METEO_YAML, "other-name");
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error ?? "", /does not match directory/);

  const badTestnet = TESTNET_SERVICE_YAML.replace(
    "network: eip155:2368",
    "network: eip155:2366",
  );
  const res = parseServiceManifest(badTestnet, "kite-search-demo");
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /eip155:2368/);

  const missingBaseUrl = TESTNET_SERVICE_YAML.replace(
    "base_url: https://search.example.com\n",
    "",
  );
  const res2 = parseServiceManifest(missingBaseUrl, "kite-search-demo");
  assert.equal(res2.ok, false);
  assert.match(res2.error ?? "", /base_url is required/);
});

test("KiteServiceRegistryClient resolves commit, isolates invalid manifests, and caches snapshots", async () => {
  const sha = "893a27509648b660bbba626b0da59619a94f04ab";
  let refCalls = 0;
  let nowMs = 1_000;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/git/ref/heads/main")) {
      refCalls++;
      return new Response(
        JSON.stringify({ object: { type: "commit", sha } }),
        { status: 200 },
      );
    }
    if (url.includes(`/git/trees/${sha}`)) {
      return new Response(
        JSON.stringify({
          truncated: false,
          tree: [
            { path: "schema/service.schema.json", type: "blob", mode: "100644" },
            {
              path: "services/open-meteo-weather/service.yaml",
              type: "blob",
              mode: "100644",
            },
            {
              path: "services/kite-search-demo/service.yaml",
              type: "blob",
              mode: "100644",
            },
            {
              path: "services/broken-svc/service.yaml",
              type: "blob",
              mode: "100644",
            },
            {
              path: "services/open-meteo-weather/k8s/service.yaml",
              type: "blob",
              mode: "100644",
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/services/open-meteo-weather/service.yaml")) {
      return new Response(OFFICIAL_OPEN_METEO_YAML, { status: 200 });
    }
    if (url.endsWith("/services/kite-search-demo/service.yaml")) {
      return new Response(TESTNET_SERVICE_YAML, { status: 200 });
    }
    if (url.endsWith("/services/broken-svc/service.yaml")) {
      return new Response("schema: 2\nname: broken\n", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const client = new KiteServiceRegistryClient();
  const snap1 = await client.fetchSnapshot({
    fetcher: mockFetch,
    now: () => nowMs,
    cacheTtlMs: 60_000,
  });

  assert.equal(snap1.commit, sha);
  assert.equal(snap1.cached, false);
  assert.equal(snap1.services.length, 2);
  assert.equal(snap1.errors.length, 1);
  assert.equal(snap1.errors[0]?.path, "services/broken-svc/service.yaml");

  nowMs += 30_000;
  const snap2 = await client.fetchSnapshot({
    fetcher: mockFetch,
    now: () => nowMs,
    cacheTtlMs: 60_000,
  });
  assert.equal(snap2.cached, true);
  assert.equal(refCalls, 1);

  const filtered = filterDiscoveredServices(snap1.services, {
    network: "testnet",
    category: "ai",
    maxPriceUsd: "0.005",
    query: "search",
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.manifest.name, "kite-search-demo");

  const tooCheap = filterDiscoveredServices(snap1.services, {
    maxPriceUsd: "0.0005",
  });
  assert.equal(tooCheap.length, 0);
});
