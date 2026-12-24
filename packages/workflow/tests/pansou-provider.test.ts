import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPanSouResourceProviderFromEnv,
  DEFAULT_PANSOU_MAX_SEARCH_ATTEMPTS,
  DEFAULT_PANSOU_SEARCH_POLL_MS,
  PANSOU_MAX_SEARCH_ATTEMPTS_ENV,
  PANSOU_SEARCH_POLL_MS_ENV,
  PanSouResourceProvider,
  normalizeResourceType,
} from "../src/index.js";
import { scoreResourceTitle } from "../src/resource-quality.js";

describe("PanSouResourceProvider", () => {
  it("never has more than two searches in flight against one server, even across providers", async () => {
    // Parallel patrol runs each build their own provider over the same PanSou,
    // which answers 502 from about four simultaneous searches.
    let inFlight = 0;
    let peak = 0;
    const fetchJson = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { code: 0, data: { total: 0 } };
    };
    const make = (baseURL: string) => new PanSouResourceProvider({ baseURL, maxSearchAttempts: 1, fetchJson });
    const a = make("https://slots.example");
    const b = make("https://slots.example/");
    await Promise.all(["k1", "k2", "k3", "k4", "k5"].map((kw, i) => (i % 2 ? a : b).search({ keyword: kw })));
    expect(peak).toBe(2);

    // A different server has its own slots.
    peak = 0;
    const c = make("https://other-a.example");
    const d = make("https://other-b.example");
    await Promise.all([c.search({ keyword: "x" }), c.search({ keyword: "y" }), d.search({ keyword: "z" }), d.search({ keyword: "w" })]);
    expect(peak).toBe(4);
  });

  it("holds the slot across a search's polls, not just each request", async () => {
    // Each search polls 3 times with waits in between. From each keyword's first
    // request start to its last request end, at most two keywords overlap.
    const spans = new Map<string, { start: number; end: number }>();
    const rounds = new Map<string, number>();
    let clock = 0;
    const provider = new PanSouResourceProvider({
      baseURL: "https://polls.example",
      maxSearchAttempts: 3,
      searchPollMs: 2,
      env: {},
      fetchJson: async (_url, init) => {
        const kw = JSON.parse(String(init?.body)).kw as string;
        const span = spans.get(kw) ?? { start: (clock += 1), end: 0 };
        spans.set(kw, span);
        await new Promise((resolve) => setTimeout(resolve, 2));
        span.end = clock += 1;
        // A fresh channel post with new links on every poll keeps the provider
        // polling all 3 attempts (a title+source repeated across rounds would be
        // deduped as the same post under the cross-round merge rules).
        const round = (rounds.get(kw) ?? 0) + 1;
        rounds.set(kw, round);
        const links = Array.from({ length: clock }, (_, i) => ({
          type: "magnet",
          url: `magnet:?xt=urn:btih:${kw}${round}${i}`,
        }));
        return {
          code: 0,
          data: { results: [{ title: `${kw} 第${round}批`, channel: `${kw}-${round}`, links }] },
        };
      },
    });
    await Promise.all(["a", "b", "c", "d"].map((kw) => provider.search({ keyword: kw })));
    const all = [...spans.values()];
    const peak = Math.max(...all.map((s) => all.filter((o) => o.start <= s.start && s.start < o.end).length));
    expect(peak).toBe(2);
  });

  it("frees the slot when a search throws", async () => {
    let calls = 0;
    const provider = new PanSouResourceProvider({
      baseURL: "https://throws.example",
      maxSearchAttempts: 1,
      fetchJson: async () => {
        calls += 1;
        throw new Error("boom");
      },
    });
    const results = await Promise.all([1, 2, 3, 4].map((n) => provider.search({ keyword: `k${n}` })));
    expect(calls).toBe(4);
    expect(results.every((r) => r.sourceHealth?.status === "unreachable" || r.candidates.length === 0)).toBe(true);
  });

  it("maps PanSou 115 and magnet links into a resource snapshot", async () => {
    const provider = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      now: () => "2026-06-11T00:00:00.000Z",
      maxSearchAttempts: 1,
      fetchJson: async (url, init) => {
        expect(url).toBe("https://pansou.example/api/search");
        expect(init).toMatchObject({
          method: "POST",
          // res:"all" returns the raw results list; src:"all" explicitly asks for
          // Telegram channels + plugins so no source family is silently dropped.
          body: JSON.stringify({ kw: "翘楚 4K", res: "all", src: "all" }),
        });
        return {
          code: 0,
          data: {
            results: [
              {
                title: "翘楚 S01E01 4K",
                channel: "telegram-a",
                links: [
                  {
                    type: "115",
                    url: "https://115.com/s/abc",
                    password: "pw1",
                    datetime: "2026-06-11",
                  },
                  {
                    type: "magnet",
                    url: "magnet:?xt=urn:btih:abc",
                  },
                ],
              },
              {
                title: "翘楚 第2集 1080p",
                channel: "telegram-b",
                links: [
                  {
                    type: "115",
                    url: "https://115.com/s/def",
                  },
                  {
                    type: "115",
                    url: "https://115.com/s/def",
                  },
                ],
              },
            ],
          },
        };
      },
    });

    const snapshot = await provider.search({ keyword: "翘楚 4K" });

    expect(snapshot).toMatchObject({
      id: expect.stringMatching(/^pansou_[0-9a-f]{12}$/),
      provider: "pansou",
      keyword: "翘楚 4K",
      createdAt: "2026-06-11T00:00:00.000Z",
    });
    const sid = snapshot.id;
    expect(snapshot.candidates).toEqual([
      expect.objectContaining({
        id: `${sid}_candidate_1`,
        snapshotId: sid,
        index: 0,
        title: "翘楚 S01E01 4K",
        type: "115",
        source: "telegram-a",
        providerPayload: {
          url: "https://115.com/s/abc",
          password: "pw1",
          datetime: "2026-06-11",
          rawType: "115",
        },
      }),
      expect.objectContaining({
        id: `${sid}_candidate_2`,
        index: 1,
        title: "翘楚 S01E01 4K",
        type: "magnet",
        providerPayload: {
          url: "magnet:?xt=urn:btih:abc",
          password: "",
          datetime: "",
          rawType: "magnet",
        },
      }),
      expect.objectContaining({
        id: `${sid}_candidate_3`,
        index: 2,
        title: "翘楚 第2集 1080p",
        type: "115",
        source: "telegram-b",
      }),
    ]);
  });

  it("recognizes UC share links as type 'uc' and keeps them out of a 夸克 drive", async () => {
    // PanSou's real shape: data.results[] = {title, channel, links[{type,url,...}]}.
    const payload = {
      code: 0,
      data: {
        total: 3,
        results: [
          {
            title: "UC 资源",
            channel: "tg",
            links: [
              { type: "uc", url: "https://drive.uc.cn/s/ad26437c945f4", password: "" },
              // rawType "uc" only NOMINATES; a lookalike host still fails the
              // parser and is dropped rather than becoming an untransferable
              // candidate the agent would burn a turn on.
              { type: "uc", url: "https://evil-uc.cn.attacker.com/s/x", password: "" },
            ],
          },
          { title: "夸克 资源", channel: "tg", links: [{ type: "quark", url: "https://pan.quark.cn/s/abc", password: "p" }] },
        ],
      },
    };

    const all = await new PanSouResourceProvider({
      baseURL: "http://pansou.test",
      maxSearchAttempts: 1,
      fetchJson: async () => payload,
    }).search({
      keyword: "k",
    });
    // The real UC link + the quark link survive; the lookalike does not.
    expect(all.candidates.map((c) => c.type).sort()).toEqual(["quark", "uc"]);

    const ucOnly = await new PanSouResourceProvider({
      baseURL: "http://pansou.test",
      maxSearchAttempts: 1,
      fetchJson: async () => payload,
      allowedTypes: ["uc"],
    }).search({ keyword: "k" });
    expect(ucOnly.candidates).toHaveLength(1);
    expect(ucOnly.candidates[0]?.type).toBe("uc");
    expect(ucOnly.candidates[0]?.providerPayload.url).toBe("https://drive.uc.cn/s/ad26437c945f4");
  });

  it("classifies a UC URL by SHAPE even when PanSou mislabels rawType", async () => {
    const provider = new PanSouResourceProvider({
      baseURL: "http://pansou.test",
      maxSearchAttempts: 1,
      fetchJson: async () => ({
        code: 0,
        data: {
          total: 2,
          results: [
            {
              title: "mislabelled",
              channel: "tg",
              links: [
                { type: "other", url: "https://drive.uc.cn/s/shapeonly123", password: "" },
                { type: "other", url: "https://evil-uc.cn.attacker.com/s/x", password: "" },
              ],
            },
          ],
        },
      }),
    });
    const result = await provider.search({ keyword: "k" });
    expect(result.candidates.map((c) => c.type)).toEqual(["uc"]); // lookalike dropped
  });

  it("recognizes quark links and filters candidates by allowedTypes (per-brand)", async () => {
    const fetchJson = async () => ({
      code: 0,
      data: {
        results: [
          {
            title: "片 1080p",
            channel: "c",
            links: [
              { type: "115", url: "https://115.com/s/a" },
              { type: "quark", url: "https://pan.quark.cn/s/abc", password: "p" },
              { type: "magnet", url: "magnet:?xt=urn:btih:z" },
            ],
          },
        ],
      },
    });

    // quark drive → only quark links
    const quarkOnly = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      maxSearchAttempts: 1,
      allowedTypes: ["quark"],
      fetchJson,
    });
    const qs = await quarkOnly.search({ keyword: "k" });
    expect(qs.candidates.map((c) => c.type)).toEqual(["quark"]);
    expect(qs.candidates[0]?.providerPayload.url).toBe("https://pan.quark.cn/s/abc");
    expect(qs.candidates[0]?.providerPayload.password).toBe("p");

    // 115 drive → only 115 + magnet (quark hidden)
    const pan115 = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      maxSearchAttempts: 1,
      allowedTypes: ["115", "magnet"],
      fetchJson,
    });
    const ps = await pan115.search({ keyword: "k" });
    expect(ps.candidates.map((c) => c.type).sort()).toEqual(["115", "magnet"]);
  });

  it("recognizes tianyi links by rawType and by cloud.189.cn share-url shape", async () => {
    const fetchJson = async () => ({
      code: 0,
      data: {
        results: [
          {
            title: "剧 1080p",
            channel: "c",
            links: [
              // PanSou-typed tianyi link (the probe-confirmed /t/<code> shape).
              { type: "tianyi", url: "https://cloud.189.cn/t/AbCd12", password: "" },
              // Loosely-typed links: the share-url shape must still win…
              { type: "others", url: "https://cloud.189.cn/web/share?code=QzYnEr&accessCode=x1y2" },
              // …but a non-share 189 URL (web portal) must NOT be classified tianyi.
              { type: "others", url: "https://cloud.189.cn/web/main/" },
              { type: "115", url: "https://115.com/s/a" },
            ],
          },
        ],
      },
    });

    // tianyi drive → only tianyi links (mirrors allowedResourceTypesForKinds(["pansou-tianyi"])).
    const tianyiOnly = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      maxSearchAttempts: 1,
      allowedTypes: ["tianyi"],
      fetchJson,
    });
    const snapshot = await tianyiOnly.search({ keyword: "k" });
    expect(snapshot.candidates.map((c) => c.type)).toEqual(["tianyi", "tianyi"]);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([
      "https://cloud.189.cn/t/AbCd12",
      "https://cloud.189.cn/web/share?code=QzYnEr&accessCode=x1y2",
    ]);
  });

  it("recognizes 123 links by rawType and by 123 mirror-domain share-url shape", async () => {
    const fetchJson = async () => ({
      code: 0,
      data: {
        results: [
          {
            title: "剧 1080p",
            channel: "c",
            links: [
              // PanSou-typed 123 link (canonical 123pan.com share shape).
              { type: "123", url: "https://www.123pan.com/s/AbCd-12", password: "" },
              // Loosely-typed links: the mirror-domain share shape must still win
              // (domain set mirrors parsePan123ShareUrl: 123pan/123684/123865/123912 · com/cn)…
              { type: "others", url: "https://www.123684.com/s/abc-1?pwd=x" },
              // …but a non-123 URL must NOT be classified 123.
              { type: "others", url: "https://cloud.189.cn/web/main/" },
              { type: "115", url: "https://115.com/s/a" },
            ],
          },
        ],
      },
    });

    // 123 drive → only 123 links (mirrors allowedResourceTypesForKinds(["pansou-123"])).
    const pan123Only = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      maxSearchAttempts: 1,
      allowedTypes: ["123"],
      fetchJson,
    });
    const snapshot = await pan123Only.search({ keyword: "k" });
    expect(snapshot.candidates.map((c) => c.type)).toEqual(["123", "123"]);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([
      "https://www.123pan.com/s/AbCd-12",
      "https://www.123684.com/s/abc-1?pwd=x",
    ]);
  });

  it("recognizes 光鸭 share links by rawType and by guangyapan.com/s/ shape, and keeps the password", async () => {
    const fetchJson = async () => ({
      code: 0,
      data: {
        results: [
          {
            title: "出入平安 (2024)",
            channel: "c",
            links: [
              { type: "guangya", url: "https://www.guangyapan.com/s/1947864096514232347_amtV6IXLP9l33m6z", password: "" },
              { type: "others", url: "https://www.guangyapan.com/s/1946057909719502939_amDq", password: "ab12" },
              // The site root is not a share.
              { type: "others", url: "https://www.guangyapan.com/" },
              // A lookalike host is not 光鸭 even if PanSou calls it guangya (Copilot #271 r3).
              { type: "guangya", url: "https://evilguangyapan.com/s/1947864096514232347_x" },
              { type: "quark", url: "https://pan.quark.cn/s/abc" },
            ],
          },
        ],
      },
    });
    const guangyaOnly = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      maxSearchAttempts: 1,
      allowedTypes: ["guangya"],
      fetchJson,
    });
    const snapshot = await guangyaOnly.search({ keyword: "k" });
    expect(snapshot.candidates.map((c) => c.type)).toEqual(["guangya", "guangya"]);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([
      "https://www.guangyapan.com/s/1947864096514232347_amtV6IXLP9l33m6z",
      "https://www.guangyapan.com/s/1946057909719502939_amDq",
    ]);
  });

  it("returns an empty snapshot when PanSou reports a non-zero code", async () => {
    const provider = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      now: () => "2026-06-11T00:00:00.000Z",
      maxSearchAttempts: 1,
      fetchJson: async () => ({ code: 400, message: "bad request" }),
    });

    const snapshot = await provider.search({ keyword: "翘楚" });

    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.provider).toBe("pansou");
    expect(snapshot.keyword).toBe("翘楚");
  });

  it("gives empty results for different keywords DIFFERENT snapshot ids", async () => {
    // Regression: empty fact lists used to hash the same `[]` regardless of
    // keyword → one shared id that collides across keywords and runs
    // (resource_snapshots.id is a global primary key, which crashed persistence).
    const provider = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      now: () => "2026-06-11T00:00:00.000Z",
      maxSearchAttempts: 1,
      fetchJson: async () => ({ code: 0, data: { results: [] } }),
    });

    const a = await provider.search({ keyword: "奥本海默" });
    const b = await provider.search({ keyword: "躲在超市后门吸烟的两人" });

    expect(a.candidates).toEqual([]);
    expect(b.candidates).toEqual([]);
    expect(a.id).not.toBe(b.id);
  });

  it("run-scopes snapshot AND candidate ids so a re-acquisition does not collide", async () => {
    // Same keyword, same results, two different runs: a content-hashing provider
    // used to yield the SAME id, so the second run's snapshot was dropped on the
    // global resource_snapshots primary key. The run id must namespace the ids.
    const provider = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      now: () => "2026-06-11T00:00:00.000Z",
      maxSearchAttempts: 1,
      fetchJson: async () => ({
        code: 0,
        data: {
          results: [
            {
              title: "奥本海默 2023 2160p",
              channel: "telegram-a",
              links: [{ type: "magnet", url: "magnet:?xt=urn:btih:" + "a".repeat(40) }],
            },
          ],
        },
      }),
    });

    const runA = await provider.search({ keyword: "奥本海默", workflowRunId: "run_a" });
    const runB = await provider.search({ keyword: "奥本海默", workflowRunId: "run_b" });
    const anon = await provider.search({ keyword: "奥本海默" });

    // Different runs → different snapshot ids (and the run id is visible in them).
    expect(runA.id).not.toBe(runB.id);
    expect(runA.id).toContain("run_a");
    expect(runB.id).toContain("run_b");
    // Candidate ids inherit the run scope.
    expect(runA.candidates[0]?.id).toContain("run_a");
    expect(runA.candidates[0]?.id).not.toBe(runB.candidates[0]?.id);
    // No run id → the legacy content-addressed form (back-compat for smoke/CLI).
    expect(anon.id).not.toContain("run_a");
    expect(anon.id.startsWith("pansou_")).toBe(true);
  });

  it("polls until PanSou's streaming results stop growing, then uses the fullest set", async () => {
    // PanSou streams: call 1 returns a quick partial slice, later calls carry the
    // async-plugin links. The provider must judge the COMPLETE set, never 抢跑.
    const responses = [
      // Call 1: a single quick 115 link.
      {
        code: 0,
        data: {
          results: [
            {
              title: "奥本海默 2023 (快取)",
              channel: "quick",
              links: [{ type: "115", url: "https://115.com/s/swA?password=aaaa", password: "aaaa", datetime: "" }],
            },
          ],
        },
      },
      // Call 2: more results have streamed in (magnet appears).
      {
        code: 0,
        data: {
          results: [
            {
              title: "奥本海默 2023 (快取)",
              channel: "quick",
              links: [{ type: "115", url: "https://115.com/s/swA?password=aaaa", password: "aaaa", datetime: "" }],
            },
            {
              title: "Oppenheimer 2023 2160p",
              channel: "plugin",
              links: [{ type: "magnet", url: "magnet:?xt=urn:btih:deadbeef", password: "", datetime: "" }],
            },
          ],
        },
      },
      // Call 3: stabilized — same as call 2 (no new links).
      {
        code: 0,
        data: {
          results: [
            {
              title: "奥本海默 2023 (快取)",
              channel: "quick",
              links: [{ type: "115", url: "https://115.com/s/swA?password=aaaa", password: "aaaa", datetime: "" }],
            },
            {
              title: "Oppenheimer 2023 2160p",
              channel: "plugin",
              links: [{ type: "magnet", url: "magnet:?xt=urn:btih:deadbeef", password: "", datetime: "" }],
            },
          ],
        },
      },
    ];
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://pansou.example",
      now: () => "2026-06-11T00:00:00.000Z",
      maxSearchAttempts: 5,
      searchPollMs: 2500,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "奥本海默" });

    // It kept polling past the partial first slice and surfaced BOTH links.
    expect(snapshot.candidates).toHaveLength(2);
    // Quality ordering puts the 2160p magnet above the unlabelled quick-cache
    // 115 entry; both facts from both polls survive.
    expect(snapshot.candidates.map((c) => c.type)).toEqual(["magnet", "115"]);
    // Stabilized at call 3 (count stopped growing) — did not burn all 5 attempts.
    expect(calls).toBe(3);
    expect(waits).toEqual([2500, 2500]);
  });
});

// 2026-07-06 field incident: a stalled PanSou instance hung the pre-agent
// search for 4.5 minutes because the default fetch had no timeout — the
// same failure class as the TMDB hang (#68). This pins the bounded-wait
// contract so a dead upstream degrades to "fewer candidates", never a
// frozen run. Uses a real HTTP server (not a fake fetchJson) because the
// timeout lives in defaultFetchJson itself.
describe("PanSouResourceProvider request timeout", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server!.close((err) => (err ? reject(err) : resolve())),
    );
    server = undefined;
  });

  it("returns an empty snapshot instead of hanging when the server never responds", async () => {
    server = createServer(() => {
      // Accept the request and go silent — no headers, no body, no end.
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const provider = new PanSouResourceProvider({
      baseURL: `http://127.0.0.1:${port}`,
      requestTimeoutMs: 200,
      maxSearchAttempts: 2,
      searchPollMs: 1,
    });

    const startedAt = Date.now();
    const snapshot = await provider.search({ keyword: "闪灵" });
    const elapsedMs = Date.now() - startedAt;

    expect(snapshot.candidates).toEqual([]);
    // One stalled attempt aborts at ~200ms and the poll loop bails on the
    // error path; well under a second proves the wait is bounded.
    expect(elapsedMs).toBeLessThan(2000);
  }, 10_000);
});

// The candidate classifier is shared with the haisou provider, so a gap here is a
// gap on both paths. Each brand must be validated by its OWN executor parser:
// trusting the declared platform alone lets an arbitrary URL become a candidate
// that then fails (or worse, gets trusted) at transfer time.
describe("normalizeResourceType — URL shape beats the declared platform", () => {
  it.each([
    ["115", "https://115.com/s/abc123"],
    ["115", "https://115cdn.com/s/abc123"],
    ["quark", "https://pan.quark.cn/s/abc123"],
    ["uc", "https://drive.uc.cn/s/abc123"],
    ["123", "https://www.123pan.cn/s/abcd"],
    ["tianyi", "https://cloud.189.cn/t/aARrYvVBbiMb"],
    ["guangya", "https://www.guangyapan.com/s/1961038051308896266_al17ELaa58LSIYXK"],
    ["aliyun", "https://www.alipan.com/s/Jj3555EpX6i"],
    ["aliyun", "https://www.aliyundrive.com/s/abc123/folder/63f9958a5f448dcec6804ef893018517d9b62fbd"],
  ])("accepts a real %s share URL", (rawType, url) => {
    expect(normalizeResourceType(rawType, url)).toBe(rawType);
  });

  it.each([
    ["115", "https://evil.example.com/whatever"],
    ["quark", "https://evil.example.com/pan.quark.cn/s/abc"],
    ["quark", "https://evilpan.quark.cn/s/abc"],
    ["uc", "https://attacker.com/drive.uc.cn/s/x"],
    ["123", "https://evil.example.com/x"],
    ["tianyi", "https://evil.example.com/x"],
    ["guangya", "https://evil.example.com/s/x"],
    ["aliyun", "https://evil.example.com/s/x"],
    ["aliyun", "https://evilalipan.com/s/abc123"],
  ])("rejects a %s candidate whose URL is not a real share link (%s)", (rawType, url) => {
    expect(normalizeResourceType(rawType, url)).toBeNull();
  });

  // Regression pin: a magnet tagged with a drive brand must stay a magnet. It used
  // to fall into the brand branch, which (once those branches started demanding a
  // real share URL) dropped it outright — quietly losing every 115-sourced torrent.
  // A mislabelled rawType must not be able to drop a link whose URL is a valid
  // share for some other brand: the shape is what the executor will act on.
  it.each([
    ["115", "https://pan.quark.cn/s/abc123", "quark"],
    ["123", "https://pan.quark.cn/s/abc123", "quark"],
    ["quark", "https://115.com/s/abc123", "115"],
    ["115", "https://drive.uc.cn/s/abc123", "uc"],
    ["tianyi", "https://www.123pan.com/s/abcd-efg", "123"],
    ["quark", "https://cloud.189.cn/t/aARrYvVBbiMb", "tianyi"],
  ])("classifies by URL shape even when rawType is mislabelled %s → %s", (rawType, url, want) => {
    expect(normalizeResourceType(rawType, url)).toBe(want);
  });

  it.each(["115", "123", "tianyi", "quark", "uc", "guangya", "magnet"])(
    "classifies a magnet as magnet even when rawType is %s",
    (rawType) => {
      expect(normalizeResourceType(rawType, "magnet:?xt=urn:btih:abc")).toBe("magnet");
    },
  );
});

type FakeLink = { type: string; url: string };
type FakeSearchResult = { title: string; channel: string; links: FakeLink[] };

const share = (title: string, channel: string, links: FakeLink[]): FakeSearchResult => ({
  title,
  channel,
  links,
});
const mag = (id: string): FakeLink => ({ type: "magnet", url: `magnet:?xt=urn:btih:${id}` });
const pan = (id: string): FakeLink => ({ type: "115", url: `https://115.com/s/${id}` });
const roundPayload = (results: unknown[], total?: number) => ({
  code: 0,
  data: total === undefined ? { results } : { total, results },
});

describe("PanSouResourceProvider — polling knobs (options > env > defaults)", () => {
  it("defaults to 6 attempts at 2000ms when neither options nor env set them", async () => {
    expect(DEFAULT_PANSOU_MAX_SEARCH_ATTEMPTS).toBe(6);
    expect(DEFAULT_PANSOU_SEARCH_POLL_MS).toBe(2000);
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://defaults.example",
      // Empty env isolates this test from any ambient PANSOU_* variables.
      env: {},
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => {
        calls += 1;
        return roundPayload([
          share(`示例 第${calls}批 1080p`, `tg-${calls}`, [mag(`default-${calls}`)]),
        ]);
      },
    });

    const snapshot = await provider.search({ keyword: "默认" });

    // Every poll brings a new fact, so only the attempt budget ends the loop.
    expect(calls).toBe(6);
    expect(waits).toEqual([2000, 2000, 2000, 2000, 2000]);
    expect(snapshot.candidates).toHaveLength(6);
  });

  it("prefers explicit options over env values", async () => {
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://options.example",
      maxSearchAttempts: 2,
      searchPollMs: 5,
      env: { [PANSOU_MAX_SEARCH_ATTEMPTS_ENV]: "9", [PANSOU_SEARCH_POLL_MS_ENV]: "77" },
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => {
        calls += 1;
        return roundPayload([share(`第${calls}批 1080p`, `tg-${calls}`, [mag(`opt-${calls}`)])]);
      },
    });

    const snapshot = await provider.search({ keyword: "选项" });

    expect(calls).toBe(2);
    expect(waits).toEqual([5]);
    expect(snapshot.candidates).toHaveLength(2);
  });

  it("reads attempts and poll delay from env when options are omitted (padded strings accepted)", async () => {
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://env.example",
      env: { [PANSOU_MAX_SEARCH_ATTEMPTS_ENV]: " 3 ", [PANSOU_SEARCH_POLL_MS_ENV]: "33" },
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => {
        calls += 1;
        return roundPayload([share(`第${calls}批 1080p`, `tg-${calls}`, [mag(`env-${calls}`)])]);
      },
    });

    await provider.search({ keyword: "环境" });

    expect(calls).toBe(3);
    expect(waits).toEqual([33, 33]);
  });

  it("ignores invalid env values and falls through invalid options to env", async () => {
    const increasing = (state: { calls: number }) => async () => {
      state.calls += 1;
      return roundPayload([
        share(`第${state.calls}批 1080p`, `tg-${state.calls}`, [mag(`inv-${state.calls}`)]),
      ]);
    };

    // Invalid env ("0" attempts, negative poll) -> defaults.
    const state = { calls: 0 };
    const waits: number[] = [];
    const invalidEnv = new PanSouResourceProvider({
      baseURL: "https://invalid-env.example",
      env: { [PANSOU_MAX_SEARCH_ATTEMPTS_ENV]: "0", [PANSOU_SEARCH_POLL_MS_ENV]: "-5" },
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: increasing(state),
    });
    await invalidEnv.search({ keyword: "无效环境" });
    expect(state.calls).toBe(6);
    expect(waits).toEqual([2000, 2000, 2000, 2000, 2000]);

    // Non-numeric / fractional env values -> defaults too.
    state.calls = 0;
    waits.length = 0;
    const nanEnv = new PanSouResourceProvider({
      baseURL: "https://nan-env.example",
      env: { [PANSOU_MAX_SEARCH_ATTEMPTS_ENV]: "abc", [PANSOU_SEARCH_POLL_MS_ENV]: "3.5" },
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: increasing(state),
    });
    await nanEnv.search({ keyword: "非数字环境" });
    expect(state.calls).toBe(6);
    expect(waits).toEqual([2000, 2000, 2000, 2000, 2000]);

    // Invalid options (0 attempts, negative poll) fall through to valid env.
    state.calls = 0;
    waits.length = 0;
    const invalidOptions = new PanSouResourceProvider({
      baseURL: "https://invalid-options.example",
      maxSearchAttempts: 0,
      searchPollMs: -1,
      env: { [PANSOU_MAX_SEARCH_ATTEMPTS_ENV]: "2", [PANSOU_SEARCH_POLL_MS_ENV]: "10" },
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: increasing(state),
    });
    await invalidOptions.search({ keyword: "无效选项" });
    expect(state.calls).toBe(2);
    expect(waits).toEqual([10]);
  });

  it("createPanSouResourceProviderFromEnv forwards the given env's polling knobs", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      requested.push(String(url));
      const round = requested.length;
      return new Response(
        JSON.stringify(
          roundPayload([
            share(`环境第${round}批 1080p`, `tg-${round}`, [mag(`factory-${round}`)]),
          ]),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    try {
      expect(() => createPanSouResourceProviderFromEnv({})).toThrow(/PANSOU_BASE_URL/);
      const provider = createPanSouResourceProviderFromEnv({
        PANSOU_BASE_URL: "https://env.example/",
        [PANSOU_MAX_SEARCH_ATTEMPTS_ENV]: "2",
        [PANSOU_SEARCH_POLL_MS_ENV]: "0",
      });
      const snapshot = await provider.search({ keyword: "环境变量" });

      expect(requested).toEqual(["https://env.example/api/search", "https://env.example/api/search"]);
      expect(snapshot.candidates).toHaveLength(2);
      expect(snapshot.keyword).toBe("环境变量");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("PanSouResourceProvider — cross-round merge and dedupe", () => {
  it("merges the union across rounds and dedupes by normalized URL (magnet case, host case, trailing slash, fragment)", async () => {
    const responses = [
      roundPayload([
        share("示例 1080p 甲", "tg-a", [
          { type: "magnet", url: "magnet:?xt=urn:btih:AAAA" },
          { type: "115", url: "https://115.com/s/b" },
        ]),
      ]),
      roundPayload([
        // A different post (new title+source) re-sharing URL variants of round 1:
        // magnet case differs, plus trailing slash and a fragment on the 115 link.
        share("示例 1080p 乙", "tg-b", [
          { type: "magnet", url: "magnet:?xt=urn:btih:aaaa" },
          { type: "115", url: "https://115.com/s/b/" },
          { type: "115", url: "https://115.com/s/b/#pwd" },
          { type: "115", url: "https://115.COM/s/b" },
          // Genuinely new share:
          { type: "115", url: "https://115.com/s/c" },
        ]),
      ]),
      roundPayload([
        share("示例 1080p 甲", "tg-a", [
          { type: "magnet", url: "magnet:?xt=urn:btih:AAAA" },
          { type: "115", url: "https://115.com/s/b" },
        ]),
        share("示例 1080p 乙", "tg-b", [{ type: "115", url: "https://115.com/s/b/" }]),
        share("示例 1080p 乙", "tg-b", [{ type: "115", url: "https://115.com/s/c" }]),
      ]),
    ];
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://merge.example",
      env: {},
      maxSearchAttempts: 5,
      searchPollMs: 7,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "合并" });

    // Stops on the third call, when a round adds nothing new.
    expect(calls).toBe(3);
    expect(waits).toEqual([7, 7]);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([
      "magnet:?xt=urn:btih:AAAA",
      "https://115.com/s/b",
      "https://115.com/s/c",
    ]);
    expect(snapshot.candidates).toHaveLength(3);
  });

  it("dedupes across rounds by normalized title+source even when the URL differs, without collapsing distinct posts", async () => {
    const responses = [
      roundPayload([share("同一帖 1080P 中字", "TG-A", [mag("one")])]),
      roundPayload([
        // Same normalized title + source, new URL -> same post re-served: skipped.
        share("同一帖 1080p 中字", "tg-a", [mag("two")]),
        // Same title, different source -> distinct post: kept.
        share("同一帖 1080p 中字", "tg-b", [mag("three")]),
        // Same source, different title -> distinct post: kept.
        share("另一帖 1080p", "tg-a", [mag("four")]),
      ]),
      roundPayload([
        share("同一帖 1080p 中字", "tg-a", [mag("two")]),
        share("同一帖 1080p 中字", "tg-b", [mag("three")]),
        share("另一帖 1080p", "tg-a", [mag("four")]),
        // "two" was already returned (on the skipped known post) in round 2;
        // a later post cannot re-introduce that URL either.
        share("后一帖 1080p", "tg-z", [mag("two")]),
      ]),
    ];
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://title-source.example",
      env: {},
      maxSearchAttempts: 5,
      searchPollMs: 4,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "同帖" });

    expect(calls).toBe(3);
    expect(waits).toEqual([4, 4]);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([
      mag("one").url,
      mag("three").url,
      mag("four").url,
    ]);
  });

  it("keeps multiple distinct links of one post within the same round (115 + magnet under one title/source)", async () => {
    const provider = new PanSouResourceProvider({
      baseURL: "https://same-round.example",
      env: {},
      maxSearchAttempts: 1,
      fetchJson: async () =>
        roundPayload([share("合集 1080p", "tg-a", [pan("multi"), mag("multi")])]),
    });

    const snapshot = await provider.search({ keyword: "合集" });

    expect(snapshot.candidates.map((c) => c.type)).toEqual(["115", "magnet"]);
    expect(snapshot.candidates).toHaveLength(2);
  });

  it("keeps every earlier fact when a later round returns a smaller result set", async () => {
    const full = roundPayload([share("示例 1080p", "tg-a", [mag("a"), mag("b"), mag("c")])]);
    const shrunk = roundPayload([share("示例 1080p", "tg-a", [mag("a")])]);
    const responses = [full, shrunk, shrunk];
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://shrink.example",
      env: {},
      maxSearchAttempts: 5,
      searchPollMs: 3,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "缩小" });

    expect(calls).toBe(2);
    expect(waits).toEqual([3]);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([
      mag("a").url,
      mag("b").url,
      mag("c").url,
    ]);
    expect(snapshot.sourceHealth?.status).toBe("healthy");
  });

  it("merges new facts from a smaller later round and ranks the merged union by quality", async () => {
    const responses = [
      roundPayload([
        share("示例 720p 甲", "tg-a", [mag("a")]),
        share("示例 1080p 乙", "tg-b", [mag("b")]),
      ]),
      // Fewer results than round 1, but it carries a new (and better) release.
      roundPayload([share("示例 4K REMUX 丙", "tg-c", [mag("c")])]),
      roundPayload([share("示例 4K REMUX 丙", "tg-c", [mag("c")])]),
    ];
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://union.example",
      env: {},
      maxSearchAttempts: 5,
      searchPollMs: 4,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "并集" });

    expect(calls).toBe(3);
    expect(waits).toEqual([4, 4]);
    // The later 4K REMUX jumps ahead; the earlier 1080p/720p facts are retained.
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([
      mag("c").url,
      mag("b").url,
      mag("a").url,
    ]);
    expect(snapshot.candidates.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(snapshot.candidates.map((c) => c.id)).toEqual(
      [1, 2, 3].map((n) => `${snapshot.id}_candidate_${n}`),
    );
  });

  it("keeps merge order for equal-quality candidates (earlier rounds first, input order within a round)", async () => {
    const responses = [
      roundPayload([share("乙 1080p", "tg-a", [mag("b")])]),
      roundPayload([
        share("甲 1080p", "tg-b", [mag("a")]),
        share("丙 1080p", "tg-c", [mag("c")]),
      ]),
      roundPayload([
        share("甲 1080p", "tg-b", [mag("a")]),
        share("丙 1080p", "tg-c", [mag("c")]),
      ]),
    ];
    let calls = 0;
    const provider = new PanSouResourceProvider({
      baseURL: "https://ties.example",
      env: {},
      maxSearchAttempts: 5,
      searchPollMs: 1,
      wait: async () => {},
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "并列" });

    expect(calls).toBe(3);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([
      mag("b").url,
      mag("a").url,
      mag("c").url,
    ]);
  });

  it("does not give up after an empty first round and merges facts from later rounds", async () => {
    const responses = [
      { code: 0, message: "success", data: { total: 0 } }, // zero-hit shape: no results key
      roundPayload([share("示例 1080p", "tg-a", [mag("late")])]),
      roundPayload([share("示例 1080p", "tg-a", [mag("late")])]),
    ];
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://empty-first.example",
      env: {},
      maxSearchAttempts: 5,
      searchPollMs: 6,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "晚到" });

    expect(calls).toBe(3);
    expect(waits).toEqual([6, 6]);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([mag("late").url]);
    expect(snapshot.sourceHealth?.status).toBe("healthy");
  });

  it("keeps polling when total claims more results than the round returned, until later rounds complete the set", async () => {
    const p1 = share("示例 1080p 甲", "tg-a", [mag("a")]);
    const p2 = share("示例 1080p 乙", "tg-b", [mag("b")]);
    const responses = [roundPayload([p1], 2), roundPayload([p1, p2], 2), roundPayload([p1, p2], 2)];
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://incomplete.example",
      env: {},
      maxSearchAttempts: 5,
      searchPollMs: 11,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "补全" });

    expect(calls).toBe(3);
    expect(waits).toEqual([11, 11]);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([mag("a").url, mag("b").url]);
  });

  it("spends the remaining attempts while total stays larger than the returned results, then returns what it has", async () => {
    const p1 = share("示例 1080p 甲", "tg-a", [mag("a")]);
    const responses = [roundPayload([p1], 3), roundPayload([p1], 3), roundPayload([p1], 3)];
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://truncated.example",
      env: {},
      maxSearchAttempts: 3,
      searchPollMs: 9,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "截断" });

    expect(calls).toBe(3);
    expect(waits).toEqual([9, 9]);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([mag("a").url]);
    expect(snapshot.sourceHealth?.status).toBe("healthy");
  });

  it("stops as soon as a round adds nothing and total no longer exceeds the returned results", async () => {
    const p1 = share("示例 1080p 甲", "tg-a", [mag("a")]);
    const responses = [roundPayload([p1], 1), roundPayload([p1], 1)];
    let calls = 0;
    const waits: number[] = [];
    const provider = new PanSouResourceProvider({
      baseURL: "https://complete-total.example",
      env: {},
      maxSearchAttempts: 5,
      searchPollMs: 8,
      wait: async (ms) => {
        waits.push(ms);
      },
      fetchJson: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    const snapshot = await provider.search({ keyword: "完整" });

    expect(calls).toBe(2);
    expect(waits).toEqual([8]);
    expect(snapshot.candidates).toHaveLength(1);
  });
});

describe("PanSouResourceProvider — quality ordering", () => {
  it("orders candidates by title quality, keeps every candidate, and renumbers index/id", async () => {
    const results = [
      share("示例 720p 普通", "tg", [mag("720")]),
      share("示例 4K REMUX HDR 中字 顶级", "tg", [mag("4k")]),
      share("示例 1080p 中字", "tg", [mag("1080zh")]),
      share("示例 枪版 1080p", "tg", [mag("cam")]),
      share("示例 1080p", "tg", [mag("1080")]),
      share("示例 未标注", "tg", [mag("plain")]),
    ];
    const provider = new PanSouResourceProvider({
      baseURL: "https://quality.example",
      env: {},
      maxSearchAttempts: 1,
      fetchJson: async () => roundPayload(results),
    });

    const snapshot = await provider.search({ keyword: "画质" });
    const again = await provider.search({ keyword: "画质" });

    // All six candidates are still present, merely reordered by quality score.
    expect(snapshot.candidates).toHaveLength(results.length);
    expect(snapshot.candidates.map((c) => c.providerPayload.url)).toEqual([
      mag("4k").url,
      mag("1080zh").url,
      mag("1080").url,
      mag("720").url,
      mag("plain").url,
      mag("cam").url,
    ]);
    // Indexes are contiguous and follow the sorted order; ids stay unique.
    expect(snapshot.candidates.map((c) => c.index)).toEqual([0, 1, 2, 3, 4, 5]);
    const ids = snapshot.candidates.map((c) => c.id);
    expect(new Set(ids).size).toBe(results.length);
    expect(ids).toEqual([1, 2, 3, 4, 5, 6].map((n) => `${snapshot.id}_candidate_${n}`));
    expect(snapshot.candidates.every((c) => c.snapshotId === snapshot.id)).toBe(true);
    // Scores are non-increasing along the emitted order.
    const scores = snapshot.candidates.map((c) => scoreResourceTitle(c.title).score);
    for (let i = 1; i < scores.length; i += 1) {
      expect(scores[i]!).toBeLessThanOrEqual(scores[i - 1]!);
    }
    // The cam copy is sorted last, never filtered out.
    expect(snapshot.candidates[5]?.title).toBe("示例 枪版 1080p");
    // Same payload -> same deterministic snapshot id and ordering.
    expect(again.id).toBe(snapshot.id);
    expect(again.candidates.map((c) => c.providerPayload.url)).toEqual(
      snapshot.candidates.map((c) => c.providerPayload.url),
    );
  });
});
