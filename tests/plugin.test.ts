// Comprehensive offline unit + mock-host integration test suite for ether.books.
// Run via: node --experimental-strip-types --test tests/plugin.test.ts (or compiled via esbuild)

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";

import {
  buildSearchQueries,
  extractTargetMeta,
  isAbridgedReleaseName,
  scoreCandidate,
  selectReleaseFiles,
} from "../src/matching.ts";
import { parseStandardEbooksAtom } from "../src/providers/standardebooks.ts";
import {
  canonicalizeGenres,
  durationLengthBucket,
  parseSeriesPosition,
  stableExternalId,
} from "../src/text.ts";
import {
  canonicalizeSeriesName,
  canonicalWorkTitle,
  isAudioOrDramatizedForBooks,
  isNonBookProduct,
  isSplitPartEdition,
} from "../src/hygiene.ts";
import { entryToKindItem, mergeEntries, reconcileStoredCatalog } from "../src/curated.ts";
import { handle } from "../src/plugin.ts";
import { comicsMatch, comicsMetronAuthHeader, comicsScore, comicsWords, parseComicsQuery } from "../src/comics.ts";
import { base64Utf8 } from "../src/text.ts";
import { storePreparedSources } from "../src/cache.ts";
import { broadSearchCategory } from "../src/resolver.ts";
import { isValidIsbn, normalizeLccn, parseBookQuery } from "../src/lookup.ts";
import {
  parseGutenbergAuthorPage,
  parseStandardEbookPage,
  parseStandardEbooksAuthorPage,
} from "../src/providers/standardebooks.ts";
import type {
  EtherHttpRequest,
  EtherHttpResponse,
  ComicsItem,
  KindItem,
  NormalizedEntry,
  SourceCandidate,
  SourceQuery,
} from "../src/types.ts";

interface MockHostState {
  kv: Map<string, string>;
  settings: Record<string, unknown>;
  secrets: Record<string, string>;
  httpHandler: (req: EtherHttpRequest) => EtherHttpResponse;
  sourcesHandler: (q: SourceQuery) => SourceCandidate[];
  storedItems: Record<string, KindItem[]>;
  logs: string[];
}

function installMockHost(overrides?: Partial<MockHostState>): MockHostState {
  const state: MockHostState = {
    kv: new Map<string, string>(),
    settings: {},
    secrets: {},
    httpHandler: () => ({ status: 404, body: "" }),
    sourcesHandler: () => [],
    storedItems: {},
    logs: [],
    ...overrides,
  };

  (globalThis as unknown as Record<string, unknown>).ether = {
    log: (...args: unknown[]) => state.logs.push(args.map(String).join(" ")),
    abort: (msg?: string) => {
      throw new Error(`__ETHER_FAULT__${JSON.stringify({ code: "aborted", message: msg || "aborted" })}`);
    },
    runtime: { limits: () => ({}) },
    kv: {
      get: (k: string) => state.kv.get(k) ?? null,
      put: (k: string, v: string) => {
        state.kv.set(k, v);
      },
      delete: (k: string) => {
        state.kv.delete(k);
      },
      list: (prefix = "") => Array.from(state.kv.keys()).filter((k) => k.startsWith(prefix)).sort(),
      usage: () => ({
        bytes: 1024,
        keys: state.kv.size,
        quotaBytes: 10 * 1024 * 1024,
        quotaKeys: 10000,
      }),
    },
    settings: { get: () => state.settings },
    secret: { get: (name: string) => state.secrets[name] ?? null },
    http: { fetch: (req: EtherHttpRequest) => state.httpHandler(req) },
    sources: {
      resolve: (q: SourceQuery) => ({ candidates: state.sourcesHandler(q) }),
    },
    kinds: {
      upsert: () => ({ accepted: 0 }),
      delete: () => undefined,
      items: (kind: string) => ({ items: state.storedItems[kind] || [] }),
    },
  };

  return state;
}

describe("text & metadata normalization", () => {
  it("parses integer index and display series_number cleanly", () => {
    assert.deepEqual(parseSeriesPosition("1"), { index: 1, display: "1" });
    assert.deepEqual(parseSeriesPosition("2.5"), { index: 2, display: "2.5" });
    assert.deepEqual(parseSeriesPosition("Book 4"), { index: 4, display: "4" });
    assert.deepEqual(parseSeriesPosition(3), { index: 3, display: "3" });
  });

  it("buckets audiobook durations accurately", () => {
    assert.equal(durationLengthBucket(4 * 3600), "Under 6 hours");
    assert.equal(durationLengthBucket(8 * 3600), "6 to 12 hours");
    assert.equal(durationLengthBucket(16 * 3600), "12 to 20 hours");
    assert.equal(durationLengthBucket(26 * 3600), "Over 20 hours");
  });

  it("canonicalizes noisy genres into clean curated taxonomy and keeps fiction out of non-fiction", () => {
    const fiction = canonicalizeGenres([
      "Space Opera",
      "Cyberpunk",
      "Epic Fantasy",
      "Detective fiction",
      "Memoirs",
    ]);
    assert.deepEqual(fiction, [
      "Science fiction",
      "Fantasy",
      "Mystery and thriller",
    ]);
    const nonFiction = canonicalizeGenres(["Memoirs", "Ancient history", "Essays"]);
    assert.deepEqual(nonFiction, [
      "Biography and memoir",
      "History",
      "Non-fiction",
    ]);
  });

  it("produces valid Ether external IDs with no colons or slashes", () => {
    const id = stableExternalId("ol", "works/OL893415W:edition/1");
    assert.match(id, /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/);
  });
});

describe("Standard Ebooks Atom parser", () => {
  it("extracts EPUB enclosure, cover artwork, authors, and genres", () => {
    const sampleXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <entry>
    <id>https://standardebooks.org/ebooks/mary-shelley/frankenstein</id>
    <title>Frankenstein</title>
    <author><name>Mary Shelley</name></author>
    <published>2025-05-01T00:00:00Z</published>
    <dc:language>en-GB</dc:language>
    <summary>A gothic science fiction classic.</summary>
    <category term="science-fiction" label="Science Fiction"/>
    <category term="horror" label="Horror"/>
    <link rel="http://opds-spec.org/image" href="https://standardebooks.org/images/covers/mary-shelley_frankenstein.jpg" type="image/jpeg"/>
    <link rel="http://opds-spec.org/acquisition" href="https://standardebooks.org/ebooks/mary-shelley/frankenstein/downloads/mary-shelley_frankenstein.epub" type="application/epub+zip"/>
  </entry>
</feed>`;
    const entries = parseStandardEbooksAtom(sampleXml);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].title, "Frankenstein");
    assert.equal(entries[0].authors[0].name, "Mary Shelley");
    assert.equal(entries[0].directSources?.[0].format, "epub");
    assert.equal(entries[0].directSources?.[0].mime, "application/epub+zip");
    assert.ok(entries[0].genres.includes("Science fiction"));
    assert.ok(entries[0].genres.includes("Horror"));
    assert.ok(entries[0].curated.includes("Free classics"));
  });
});

describe("matching & release file selection", () => {
  const duneBook: KindItem = entryToKindItem({
    kind: "books",
    source: "openlibrary",
    sourceId: "ol-OL893415W",
    title: "Dune",
    year: 1965,
    authors: [{ name: "Frank Herbert", role: "Author" }],
    series: "Dune",
    seriesIndex: 1,
    seriesNumber: "1",
    genres: ["Science fiction"],
    curated: ["Series to start"],
    isbn: "9780441172719",
    isbn13: "9780441172719",
    format: "epub",
  });

  const hailMaryAudio: KindItem = entryToKindItem({
    kind: "audiobooks",
    source: "audible",
    sourceId: "aud-B08G9PRS1K",
    title: "Project Hail Mary",
    year: 2021,
    authors: [{ name: "Andy Weir", role: "Author" }],
    narrators: [{ name: "Ray Porter", role: "Narrator" }],
    genres: ["Science fiction"],
    curated: ["Popular this week"],
    asin: "B08G9PRS1K",
    durationSec: 58200, // 16h 10m
    unabridged: true,
    format: "m4b",
  });

  it("detects abridged vs unabridged accurately", () => {
    assert.equal(isAbridgedReleaseName("Dune (Abridged) MP3"), true);
    assert.equal(isAbridgedReleaseName("Dune [Unabridged] M4B"), false);
    assert.equal(isAbridgedReleaseName("Dune.Abridged.Edition.MP3"), true);
  });

  it("hard-rejects abridged releases when unabridged is requested", () => {
    const res = scoreCandidate(hailMaryAudio, {
      title: "Andy Weir - Project Hail Mary (Abridged) MP3",
      size: 200_000_000,
    });
    assert.equal(res.rejected, true);
    assert.ok(res.reasons.some((r) => r.includes("abridged")));
  });

  it("rejects study guides and summaries", () => {
    const res = scoreCandidate(duneBook, {
      title: "Study Guide and Summary of Dune by Frank Herbert EPUB",
      size: 250_000,
    });
    assert.equal(res.rejected, true);
  });

  it("penalizes wrong sequel titles like Dune Messiah for Dune", () => {
    const exact = scoreCandidate(duneBook, {
      title: "Frank Herbert - Dune (1965) Retail EPUB",
      size: 2_500_000,
      cached: true,
    });
    const sequel = scoreCandidate(duneBook, {
      title: "Frank Herbert - Dune Messiah (1969) Retail EPUB",
      size: 2_400_000,
      cached: true,
    });
    assert.ok(exact.score > sequel.score + 0.25, `expected exact (${exact.score}) >> sequel (${sequel.score})`);
  });

  it("rewards narrator match + M4B + runtime-consistent size on audiobooks", () => {
    const good = scoreCandidate(hailMaryAudio, {
      title: "Andy Weir - Project Hail Mary (Unabridged) [Ray Porter] M4B",
      size: 480_000_000,
      cached: true,
    });
    const tiny = scoreCandidate(hailMaryAudio, {
      title: "Andy Weir - Project Hail Mary MP3",
      size: 12_000_000, // ~1.6 kbps -> bogus sample/corrupt
    });
    assert.equal(good.rejected, false);
    assert.ok(good.score >= 0.85, `expected high score, got ${good.score}`);
    assert.ok(good.score > tiny.score + 0.3);
  });

  it("selects matching EPUB inside an author anthology pack with exact file & fileIndex", () => {
    const sel = selectReleaseFiles(duneBook, [
      { index: 0, path: "Frank Herbert Pack/cover.jpg", size: 80_000 },
      { index: 1, path: "Frank Herbert Pack/Dune Messiah.epub", size: 1_900_000 },
      { index: 2, path: "Frank Herbert Pack/Dune.pdf", size: 8_000_000 },
      { index: 3, path: "Frank Herbert Pack/Dune.epub", size: 2_200_000 },
    ]);
    assert.ok(sel);
    assert.equal(sel.file?.index, 3);
    assert.equal(sel.file?.path, "Frank Herbert Pack/Dune.epub");
    assert.equal(sel.mime, "application/epub+zip");
  });

  it("selects ordered MP3 chapters by natural numeric order and honors partIndex", () => {
    const files = [
      { index: 0, path: "Book/Chapter 10.mp3", size: 15_000_000 },
      { index: 1, path: "Book/Chapter 2.mp3", size: 14_000_000 },
      { index: 2, path: "Book/Chapter 1.mp3", size: 13_000_000 },
      { index: 3, path: "Book/cover.jpg", size: 90_000 },
    ];
    const p0 = selectReleaseFiles(hailMaryAudio, files, 0);
    const p1 = selectReleaseFiles(hailMaryAudio, files, 1);
    const p2 = selectReleaseFiles(hailMaryAudio, files, 2);
    assert.equal(p0?.file?.path, "Book/Chapter 1.mp3");
    assert.equal(p0?.file?.index, 2);
    assert.equal(p1?.file?.path, "Book/Chapter 2.mp3");
    assert.equal(p1?.file?.index, 1);
    assert.equal(p2?.file?.path, "Book/Chapter 10.mp3");
    assert.equal(p2?.file?.index, 0);
  });

  it("omits guessed fileHint and sets accurate mime for archive-wrapped Usenet releases (W186 #659)", () => {
    const sel = selectReleaseFiles(duneBook, [
      { index: 0, path: "Frank.Herbert.Dune.part1.rar", size: 1_500_000 },
      { index: 1, path: "Frank.Herbert.Dune.par2", size: 50_000 },
    ]);
    assert.ok(sel);
    assert.equal(sel.isArchive, true);
    assert.equal(sel.fileHint, undefined);
    assert.equal(sel.mime, "application/epub+zip");

    const audioSel = selectReleaseFiles(hailMaryAudio, [
      { index: 0, path: "Andy.Weir.Project.Hail.Mary.MP3.part1.rar", size: 50_000_000 },
    ]);
    assert.ok(audioSel);
    assert.equal(audioSel.isArchive, true);
    assert.equal(audioSel.fileHint, undefined);
    assert.equal(audioSel.mime, "audio/mpeg");
  });

  it("builds concise prioritized search queries including ISBN/ASIN", () => {
    const qBook = buildSearchQueries(duneBook);
    assert.deepEqual(qBook, ["Dune herbert", "9780441172719", "Dune"]);
    const qAudio = buildSearchQueries(hailMaryAudio);
    assert.deepEqual(qAudio, ["Project Hail Mary weir", "B08G9PRS1K", "Project Hail Mary"]);
  });
});

describe("mergeEntries deduplication", () => {
  it("keeps direct public-domain source while preserving awards & curated shelves", () => {
    const ol: NormalizedEntry = {
      kind: "books",
      source: "openlibrary",
      sourceId: "ol-OL1W",
      title: "Frankenstein",
      authors: [{ name: "Mary Shelley", role: "Author", thumb: "https://covers.openlibrary.org/a/olid/OL1A-M.jpg" }],
      genres: ["Science fiction"],
      awards: ["Classic Hall of Fame"],
      curated: ["Popular this week"],
      coverUrl: "https://covers.openlibrary.org/b/id/1-L.jpg",
    };
    const se: NormalizedEntry = {
      kind: "books",
      source: "standard-ebooks",
      sourceId: "se-mary-shelley-frankenstein",
      title: "Frankenstein",
      authors: [{ name: "Mary Shelley", role: "Author" }],
      genres: ["Classics", "Horror"],
      curated: ["Free classics"],
      directSources: [
        { url: "https://standardebooks.org/frankenstein.epub", mime: "application/epub+zip", format: "epub" },
      ],
    };
    const merged = mergeEntries([ol, se]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].source, "standard-ebooks");
    assert.equal(merged[0].directSources?.length, 1);
    assert.ok(merged[0].curated.includes("Popular this week"));
    assert.ok(merged[0].curated.includes("Free classics"));
    assert.ok(merged[0].awards?.includes("Classic Hall of Fame"));
    assert.equal(merged[0].authors[0].thumb, "https://covers.openlibrary.org/a/olid/OL1A-M.jpg");
  });
});

describe("end-to-end plugin routes with mock host", () => {
  beforeEach(() => {
    installMockHost();
  });

  it("resolves indexer + debrid_check + release_files with explicit file & fileIndex", () => {
    const queriesSeen: string[] = [];
    installMockHost({
      sourcesHandler: (q) => {
        queriesSeen.push(q.kind);
        if (q.kind === "indexer_search") {
          return [
            {
              infoHash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
              title: "Frank Herbert - Dune (1965) EPUB",
              size: 2_400_000,
              indexer: "MockIndex",
            },
          ];
        }
        if (q.kind === "debrid_check") {
          return [{ infoHash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", cached: true }];
        }
        if (q.kind === "release_files") {
          return [
            {
              infoHash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
              cached: true,
              files: [
                { index: 0, path: "Dune/cover.jpg", size: 100_000 },
                { index: 1, path: "Dune/Frank Herbert - Dune.epub", size: 2_300_000 },
              ],
            },
          ];
        }
        return [];
      },
    });

    const resp = handle({
      method: "POST",
      path: "/ether/v1/kinds/books/resolve",
      body: JSON.stringify({
        item: {
          id: "ol-OL893415W",
          level: "book",
          title: "Dune",
          year: 1965,
          playable: true,
          fields: { authors: [{ name: "Frank Herbert", role: "Author" }] },
          hints: {
            kind: "books",
            source: "openlibrary",
            sourceId: "ol-OL893415W",
            title: "Dune",
            authors: ["Frank Herbert"],
          },
        },
      }),
    });

    assert.equal(resp.status, 200);
    const parsed = (typeof resp.body === "string" ? JSON.parse(resp.body) : resp.body) as {
      sources: Array<{ pattern: string; mime: string; release: { file: string; fileIndex: number } }>;
    };
    assert.equal(parsed.sources.length, 1);
    assert.equal(parsed.sources[0].pattern, "release");
    assert.equal(parsed.sources[0].mime, "application/epub+zip");
    assert.equal(parsed.sources[0].release.file, "Dune/Frank Herbert - Dune.epub");
    assert.equal(parsed.sources[0].release.fileIndex, 1);
    assert.ok(queriesSeen.includes("indexer_search"));
    assert.ok(queriesSeen.includes("debrid_check"));
    assert.ok(queriesSeen.includes("release_files"));
  });

  it("propagates __ETHER_FAULT__ check_dependency errors without swallowing them", () => {
    installMockHost({
      httpHandler: () => {
        const err = new Error('__ETHER_FAULT__{"code":"check_dependency","message":"needs live test"}') as Error & {
          code?: string;
        };
        err.code = "check_dependency";
        throw err;
      },
    });

    assert.throws(
      () =>
        handle({
          method: "POST",
          path: "/ether/v1/kinds/books/browse",
          body: JSON.stringify({ limit: 10 }),
        }),
      /check_dependency/,
    );
  });

  it("keeps hints strictly under 16 KiB for 180-chapter audiobooks and resolves partIndex via KV", () => {
    installMockHost();
    const parts = Array.from({ length: 180 }, (_, i) => ({
      name: `Chapter ${i + 1}: A Very Long Chapter Subtitle About The Count of Monte Cristo`,
      mime: "audio/mpeg",
      durationSec: 600 + i,
    }));
    const partUrls = Array.from(
      { length: 180 },
      (_, i) => `https://archive.org/download/count_monte_cristo_librivox/ch_${String(i + 1).padStart(3, "0")}.mp3`,
    );
    const item = entryToKindItem({
      kind: "audiobooks",
      source: "librivox",
      sourceId: "lv-47",
      title: "The Count of Monte Cristo",
      authors: [{ name: "Alexandre Dumas", role: "Author" }],
      narrators: [{ name: "David Clarke", role: "Narrator" }],
      genres: ["Classics"],
      curated: ["Free classics"],
      durationSec: 180 * 650,
      unabridged: true,
      format: "mp3",
      parts,
      partUrls,
    });
    const hintsBytes = JSON.stringify(item.hints).length;
    assert.ok(hintsBytes < 16_384, `expected hints < 16384 bytes, got ${hintsBytes}`);

    const resp = handle({
      method: "POST",
      path: "/ether/v1/kinds/audiobooks/resolve",
      body: JSON.stringify({ item, partIndex: 120 }),
    });
    assert.equal(resp.status, 200);
    const body = resp.body as { sources: Array<{ url: string; pattern: string; mime: string }> };
    assert.equal(body.sources.length, 1);
    assert.equal(
      body.sources[0].url,
      "https://archive.org/download/count_monte_cristo_librivox/ch_121.mp3",
    );
    assert.equal(body.sources[0].pattern, "range");
    assert.equal(body.sources[0].mime, "audio/mpeg");
  });

  it("supports /changes without deleting live-searched or expanded items", () => {
    const r1 = handle({
      method: "POST",
      path: "/ether/v1/kinds/books/changes",
      body: JSON.stringify({ cursor: "", limit: 100 }),
    });
    const b1 = (typeof r1.body === "string" ? JSON.parse(r1.body) : r1.body) as {
      complete: boolean;
      deletes: string[];
      nextCursor: string;
    };
    assert.equal(b1.complete, true);
    assert.deepEqual(b1.deletes, []);
    assert.match(b1.nextCursor, /^v\d+:\d+$/);

    // Steady-state call with fresh cursor returns empty upserts & deletes
    const r2 = handle({
      method: "POST",
      path: "/ether/v1/kinds/books/changes",
      body: JSON.stringify({ cursor: b1.nextCursor, limit: 100 }),
    });
    const b2 = (typeof r2.body === "string" ? JSON.parse(r2.body) : r2.body) as {
      complete: boolean;
      upserts: unknown[];
      deletes: string[];
    };
    assert.equal(b2.complete, true);
    assert.deepEqual(b2.upserts, []);
    assert.deepEqual(b2.deletes, []);
  });

  it("drops dead and playbackFailed Usenet posts via usenet_check (#665) before release_files", () => {
    const inspected: string[] = [];
    const checked: string[] = [];
    installMockHost({
      sourcesHandler: (q) => {
        if (q.kind === "indexer_search") {
          return [
            {
              nzbUrl: "https://nzb.example/dead-scene.nzb",
              title: "Andy Weir - Project Hail Mary - Ray Porter Unabridged M4B",
              size: 460_000_000,
              indexer: "NZBGeek",
            },
            {
              nzbUrl: "https://nzb.example/playback-failed.nzb",
              title: "Andy Weir - Project Hail Mary - Ray Porter Unabridged M4B REPACK",
              size: 465_000_000,
              indexer: "NZBPlanet",
            },
            {
              nzbUrl: "https://nzb.example/live-usenet.nzb",
              title: "Andy Weir - Project Hail Mary - Ray Porter Unabridged MP3",
              size: 450_000_000,
              indexer: "DrunkenSlug",
            },
          ];
        }
        if (q.kind === "usenet_check") {
          const url = q.nzbUrl || q.candidate?.nzbUrl || "";
          checked.push(url);
          if (url.includes("dead-scene")) {
            return [{ nzbUrl: url, usenetCheck: { available: false, checked: 16, missing: 16, reason: "articles_missing" } }];
          }
          if (url.includes("playback-failed")) {
            return [{ nzbUrl: url, usenetCheck: { available: false, checked: 0, missing: 0, cached: true, playbackFailed: true, reason: "playback_article_missing" } }];
          }
          return [{ nzbUrl: url, usenetCheck: { available: true, checked: 16, missing: 0 } }];
        }
        if (q.kind === "release_files") {
          const url = q.candidate?.nzbUrl || "";
          inspected.push(url);
          return [
            {
              nzbUrl: url,
              files: [{ index: 0, path: "Project Hail Mary.mp3", size: 450_000_000 }],
            },
          ];
        }
        return [];
      },
    });

    const resp = handle({
      method: "POST",
      path: "/ether/v1/kinds/audiobooks/resolve",
      body: JSON.stringify({
        item: {
          id: "aud-B08G9PRS1K",
          level: "audiobook",
          title: "Project Hail Mary",
          year: 2021,
          playable: true,
          fields: {
            authors: [{ name: "Andy Weir", role: "Author" }],
            narrators: [{ name: "Ray Porter", role: "Narrator" }],
          },
          hints: {
            kind: "audiobooks",
            source: "audible",
            sourceId: "aud-B08G9PRS1K",
            title: "Project Hail Mary",
            authors: ["Andy Weir"],
            narrators: ["Ray Porter"],
            durationSec: 58_200,
            unabridged: true,
          },
        },
      }),
    });

    assert.equal(resp.status, 200);
    const body = resp.body as { sources: Array<{ release: { nzbUrl?: string; file?: string } }> };
    assert.equal(body.sources.length, 1);
    assert.equal(body.sources[0].release.nzbUrl, "https://nzb.example/live-usenet.nzb");
    assert.equal(body.sources[0].release.file, "Project Hail Mary.mp3");
    assert.equal(checked.length, 3);
    assert.deepEqual(inspected, ["https://nzb.example/live-usenet.nzb"]);
  });

  it("evicts a previously cached Usenet source when a later usenet_check reports playbackFailed", () => {
    let failFirst = false;
    installMockHost({
      sourcesHandler: (q) => {
        if (q.kind === "indexer_search") {
          return [
            {
              nzbUrl: "https://nzb.example/flaky.nzb",
              title: "Frank Herbert - Dune (1965) EPUB",
              size: 2_100_000,
              indexer: "NZBGeek",
            },
            {
              infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              title: "Frank Herbert - Dune (1965) EPUB Retail",
              size: 2_000_000,
              indexer: "MockTorrent",
            },
          ];
        }
        if (q.kind === "debrid_check") {
          return [{ infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", cached: false }];
        }
        if (q.kind === "usenet_check") {
          return [
            {
              nzbUrl: "https://nzb.example/flaky.nzb",
              usenetCheck: failFirst
                ? { available: false, checked: 0, missing: 0, cached: true, playbackFailed: true, reason: "playback_article_corrupt" }
                : { available: true, checked: 8, missing: 0 },
            },
          ];
        }
        if (q.kind === "release_files") {
          if (q.candidate?.nzbUrl) {
            return [{ nzbUrl: q.candidate.nzbUrl, files: [{ index: 0, path: "Dune.epub", size: 2_100_000 }] }];
          }
          return [{ infoHash: q.infoHash, files: [{ index: 0, path: "Dune-Retail.epub", size: 2_000_000 }] }];
        }
        return [];
      },
    });

    const item = {
      id: "ol-OL893415W",
      level: "book",
      title: "Dune",
      year: 1965,
      playable: true,
      fields: { authors: [{ name: "Frank Herbert", role: "Author" }] },
      hints: {
        kind: "books",
        source: "openlibrary",
        sourceId: "ol-OL893415W",
        title: "Dune",
        authors: ["Frank Herbert"],
      },
    };

    const r1 = handle({ method: "POST", path: "/ether/v1/kinds/books/resolve", body: JSON.stringify({ item }) });
    const b1 = r1.body as { sources: Array<{ release: { nzbUrl?: string; infoHash?: string } }> };
    assert.equal(b1.sources.length, 2);
    assert.equal(b1.sources[0].release.nzbUrl, "https://nzb.example/flaky.nzb");

    // Simulate Ether recording playbackFailed on the NZB; next /resolve hits KV cache
    // and immediately filters out the failed NZB via usenet_check.
    failFirst = true;
    const r2 = handle({ method: "POST", path: "/ether/v1/kinds/books/resolve", body: JSON.stringify({ item }) });
    const b2 = r2.body as { sources: Array<{ release: { nzbUrl?: string; infoHash?: string } }> };
    assert.equal(b2.sources.length, 1);
    assert.equal(b2.sources[0].release.infoHash, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  });

  it("gracefully degrades when usenet_check is rate_limited or unsupported on older hosts", () => {
    let usenetCalls = 0;
    installMockHost({
      sourcesHandler: (q) => {
        if (q.kind === "indexer_search") {
          return [
            {
              nzbUrl: "https://nzb.example/one.nzb",
              title: "Frank Herbert - Dune (1965) EPUB",
              size: 2_100_000,
              indexer: "NZBGeek",
            },
            {
              nzbUrl: "https://nzb.example/two.nzb",
              title: "Frank Herbert - Dune (1965) EPUB v2",
              size: 2_200_000,
              indexer: "NZBPlanet",
            },
          ];
        }
        if (q.kind === "usenet_check") {
          usenetCalls++;
          throw new Error("rate_limited: usenet_check is limited to 20 per minute");
        }
        if (q.kind === "release_files") {
          return [{ nzbUrl: q.candidate?.nzbUrl, files: [{ index: 0, path: "Dune.epub", size: 2_100_000 }] }];
        }
        return [];
      },
    });

    const resp = handle({
      method: "POST",
      path: "/ether/v1/kinds/books/resolve",
      body: JSON.stringify({
        item: {
          id: "ol-OL893415W",
          level: "book",
          title: "Dune",
          year: 1965,
          playable: true,
          fields: { authors: [{ name: "Frank Herbert", role: "Author" }] },
          hints: {
            kind: "books",
            source: "openlibrary",
            sourceId: "ol-OL893415W",
            title: "Dune",
            authors: ["Frank Herbert"],
          },
        },
      }),
    });

    assert.equal(resp.status, 200);
    const body = resp.body as { sources: Array<{ release: { nzbUrl?: string } }> };
    assert.equal(body.sources.length, 2);
    // Stops retrying usenet_check after rate_limited on the first candidate
    assert.equal(usenetCalls, 1);
  });
});

describe("catalogue hygiene, biography categorization, and series edition filtering", () => {
  it("filters non-book merchandise, sheet music, albums, and RPG handbooks while keeping biographies", () => {
    assert.equal(
      isNonBookProduct({
        kind: "books",
        title: "AC/DC - Back in Black - Wall Poster",
        authors: ["Ac/DC"],
        publishers: ["Aquarius Entertainment Merchandising, Incorporated"],
      }),
      true,
    );
    assert.equal(
      isNonBookProduct({
        kind: "books",
        title: "AC/DC",
        authors: ["AC/DC"],
        publishers: ["Leonard Corporation, Hal"],
        subjects: ["Guitar music", "Rock music"],
      }),
      true,
    );
    assert.equal(
      isNonBookProduct({
        kind: "books",
        title: "Back in black",
        authors: ["AC/DC (Musical group)"],
        publishers: ["Atco"],
      }),
      true,
    );
    assert.equal(
      isNonBookProduct({
        kind: "books",
        title: "Cosmere RPG Stormlight Handbook",
        authors: ["Johnny O'Neal"],
        publishers: ["Brotherwise Games, LLC"],
      }),
      true,
    );
    // Legitimate biographies MUST be kept!
    assert.equal(
      isNonBookProduct({
        kind: "books",
        title: "AC/DC",
        authors: ["Mick Wall"],
        publishers: ["Orion Publishing Group, Limited"],
        subjects: ["AC/DC (Musical group)", "Rock musicians", "Biography"],
      }),
      false,
    );
    assert.equal(
      isNonBookProduct({
        kind: "books",
        title: "AC/DC: hard rock band",
        authors: ["Heather Miller"],
        publishers: ["Enslow"],
      }),
      false,
    );
  });

  it("excludes GraphicAudio dramatised editions and split-part editions from books", () => {
    assert.equal(
      isAudioOrDramatizedForBooks({
        kind: "books",
        title: "The Stormlight Archive 1",
        subtitle: "The Way of Kings (1 of 5)",
        publishers: ["Graphic Audio LLC"],
      }),
      true,
    );
    assert.equal(
      isSplitPartEdition("The Way of Kings, Part One", undefined, "books", true),
      true,
    );
    assert.equal(
      isSplitPartEdition("The Stormlight Archive 1", "The Way of Kings (1 of 5)", "books", true),
      true,
    );
    // A real print book with both audio/GraphicAudio and print publishers in OL is kept!
    assert.equal(
      isAudioOrDramatizedForBooks({
        kind: "books",
        title: "The Way of Kings",
        publishers: ["Orion Publishing Group, Limited", "Tor", "Graphic Audio, LLC.", "Tor Books"],
      }),
      false,
    );
    assert.equal(
      isAudioOrDramatizedForBooks({
        kind: "books",
        title: "Wind and Truth",
        publishers: ["Macmillan Audio", "Doherty Associates, LLC, Tom", "Nova"],
      }),
      false,
    );
  });

  it("categorizes AC/DC biographies under Biography and memoir and filters posters in live search", () => {
    installMockHost({
      settings: { enable_standard_ebooks: false, enable_gutenberg: false },
      httpHandler: (req) => {
        if (req.url.includes("openlibrary.org/search.json")) {
          return {
            status: 200,
            body: JSON.stringify({
              docs: [
                {
                  key: "/works/OL26801003W",
                  title: "AC/DC - Back in Black - Wall Poster",
                  author_name: ["Ac/DC"],
                  publisher: ["Aquarius Entertainment Merchandising, Incorporated"],
                },
                {
                  key: "/works/OL8352310W",
                  title: "AC/DC",
                  author_name: ["AC/DC"],
                  publisher: ["Leonard Corporation, Hal"],
                  subject: ["Guitar music", "Rock music"],
                },
                {
                  key: "/works/OL19707203W",
                  title: "AC/DC",
                  author_name: ["Mick Wall"],
                  publisher: ["Orion Publishing Group, Limited"],
                  subject: ["AC/DC (Musical group)", "Rock musicians", "Biography"],
                  first_publish_year: 2012,
                  number_of_pages_median: 437,
                },
                {
                  key: "/works/OL9770299W",
                  title: "AC/DC",
                  author_name: ["Ethan Schlesinger"],
                  publisher: ["Mason Crest"],
                  subject: ["AC/DC (Musical group)", "Rock musicians", "Juvenile literature"],
                  first_publish_year: 2008,
                },
                {
                  key: "/works/OL5822028W",
                  title: "AC/DC: hard rock band",
                  author_name: ["Heather Miller"],
                  publisher: ["Enslow"],
                  first_publish_year: 2009,
                },
              ],
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });

    const resp = handle({
      method: "POST",
      path: "/ether/v1/kinds/books/search",
      body: JSON.stringify({ query: "AC/DC", limit: 20 }),
    });
    assert.equal(resp.status, 200);
    const items = (resp.body as { items: KindItem[] }).items;
    assert.equal(items.length, 3);
    assert.ok(!items.some((i) => /poster/i.test(i.title)));
    assert.ok(!items.some((i) => i.id === "ol-OL8352310W"));
    for (const bio of items) {
      const genres = bio.fields.genres as string[];
      assert.ok(genres.includes("Biography and memoir"), `expected biography genre on ${bio.id}: ${genres}`);
      assert.ok(!genres.includes("Literary fiction"), `should not be literary fiction on ${bio.id}`);
      assert.ok(!/literary fiction/i.test(bio.summary || ""), `bad summary on ${bio.id}: ${bio.summary}`);
    }
  });

  it("enforces one canonical edition per work and per series slot across books and audiobooks", () => {
    assert.equal(canonicalizeSeriesName("Stormlight Archive"), "The Stormlight Archive");
    assert.equal(canonicalizeSeriesName("Red Rising Saga"), "Red Rising");
    assert.equal(canonicalWorkTitle("Red Rising (Part 1 of 2) (Dramatized Adaptation)"), "red rising");

    const bookEntries: NormalizedEntry[] = [
      {
        kind: "books",
        source: "openlibrary",
        sourceId: "ol-OL15358691W",
        title: "The Way of Kings",
        authors: [{ name: "Brandon Sanderson", role: "Author" }],
        series: "Stormlight Archive",
        seriesIndex: 1,
        seriesNumber: "1",
        genres: ["Fantasy"],
        curated: ["Popular this week"],
        publisher: "Tor",
        pages: 1008,
        coverUrl: "https://covers.openlibrary.org/b/id/1-L.jpg",
      },
      {
        kind: "books",
        source: "openlibrary",
        sourceId: "ol-OL37894320W",
        title: "The Stormlight Archive 1",
        subtitle: "The Way of Kings (1 of 5)",
        authors: [{ name: "Brandon Sanderson", role: "Author" }],
        series: "The Stormlight Archive",
        genres: ["Fantasy"],
        curated: [],
        publisher: "Graphic Audio LLC",
      },
      {
        kind: "books",
        source: "openlibrary",
        sourceId: "ol-OL22983697W",
        title: "The Way of Kings, Part One",
        authors: [{ name: "Brandon Sanderson", role: "Author" }],
        series: "The Stormlight Archive",
        genres: ["Fantasy"],
        curated: [],
        publisher: "Gollancz",
      },
      {
        kind: "books",
        source: "openlibrary",
        sourceId: "ol-OL16813053W",
        title: "Words of Radiance",
        authors: [{ name: "Brandon Sanderson", role: "Author" }],
        series: "The Stormlight Archive",
        seriesIndex: 2,
        seriesNumber: "2",
        genres: ["Fantasy"],
        curated: [],
        publisher: "Tor",
        pages: 1088,
        coverUrl: "https://covers.openlibrary.org/b/id/2-L.jpg",
      },
    ];

    const mergedBooks = mergeEntries(bookEntries);
    assert.deepEqual(
      mergedBooks.map((e) => [e.sourceId, e.series, e.seriesIndex]),
      [
        ["ol-OL15358691W", "The Stormlight Archive", 1],
        ["ol-OL16813053W", "The Stormlight Archive", 2],
      ],
    );

    const audioEntries: NormalizedEntry[] = [
      {
        kind: "audiobooks",
        source: "audible",
        sourceId: "aud-B00I2VWW5U",
        title: "Red Rising",
        authors: [{ name: "Pierce Brown", role: "Author" }],
        narrators: [{ name: "Tim Gerard Reynolds", role: "Narrator" }],
        series: "Red Rising Saga",
        seriesIndex: 1,
        seriesNumber: "1",
        genres: ["Science fiction"],
        curated: [],
        unabridged: true,
        durationSec: 58200,
        coverUrl: "https://m.media-amazon.com/images/I/rr.jpg",
      },
      {
        kind: "audiobooks",
        source: "audible",
        sourceId: "aud-B0BVGTFDWN",
        title: "Red Rising (Part 1 of 2) (Dramatized Adaptation)",
        authors: [{ name: "Pierce Brown", role: "Author" }],
        series: "Red Rising",
        seriesIndex: 1,
        seriesNumber: "1",
        genres: ["Science fiction"],
        curated: [],
        publisher: "Graphic Audio LLC",
      },
      {
        kind: "audiobooks",
        source: "audible",
        sourceId: "aud-B00DRAMATZ",
        title: "Red Rising (Dramatized Adaptation)",
        authors: [{ name: "Pierce Brown", role: "Author" }],
        series: "Red Rising",
        seriesIndex: 1,
        seriesNumber: "1",
        genres: ["Science fiction"],
        curated: [],
        publisher: "Graphic Audio LLC",
      },
    ];

    const mergedAudio = mergeEntries(audioEntries);
    assert.equal(mergedAudio.length, 1);
    assert.equal(mergedAudio[0].sourceId, "aud-B00I2VWW5U");
    assert.equal(mergedAudio[0].series, "Red Rising");
  });

  it("reconciles stored junk and misclassified biographies on /changes revision upgrade", () => {
    const mkItem = (id: string, title: string, extra: Partial<KindItem> = {}): KindItem => ({
      id,
      level: "book",
      title,
      playable: true,
      fields: {
        authors: [{ name: "Test Author", role: "Author" }],
        genres: ["Literary fiction"],
        ...(extra.fields || {}),
      },
      hints: {
        kind: "books",
        source: "openlibrary",
        sourceId: id,
        title,
        authors: ["Test Author"],
        ...(extra.hints || {}),
      },
      ...extra,
    });

    installMockHost({
      settings: { enable_openlibrary: false, enable_standard_ebooks: false, enable_gutenberg: false },
      storedItems: {
        books: [
          mkItem("ol-OL26801003W", "AC/DC - Back in Black - Wall Poster", {
            fields: {
              authors: [{ name: "Ac/DC", role: "Author" }],
              publisher: "Aquarius Entertainment Merchandising, Incorporated",
              genres: ["Literary fiction"],
            },
          }),
          mkItem("ol-OL37894320W", "The Stormlight Archive 1: The Way of Kings (1 of 5)", {
            fields: {
              authors: [{ name: "Brandon Sanderson", role: "Author" }],
              publisher: "Graphic Audio LLC",
              series: "The Stormlight Archive",
              genres: ["Literary fiction"],
            },
          }),
          mkItem("ol-OL5822028W", "AC/DC: hard rock band", {
            summary: "A literary fiction book by Heather Miller (2009).",
            fields: {
              authors: [{ name: "Heather Miller", role: "Author" }],
              publisher: "Enslow",
              genres: ["Literary fiction"],
            },
          }),
          mkItem("ol-KEEP1", "Dune"),
          mkItem("ol-KEEP2", "Foundation"),
          mkItem("ol-KEEP3", "Hyperion"),
          mkItem("ol-KEEP4", "Neuromancer"),
          mkItem("ol-KEEP5", "Snow Crash"),
        ],
      },
    });

    const resp = handle({
      method: "POST",
      path: "/ether/v1/kinds/books/changes",
      body: JSON.stringify({ cursor: "v2:1700000000", limit: 100 }),
    });
    assert.equal(resp.status, 200);
    const page = resp.body as { upserts: KindItem[]; deletes: string[]; nextCursor: string; complete: boolean };
    assert.ok(page.nextCursor.startsWith("v6:"));
    assert.ok(page.deletes.includes("ol-OL26801003W"));
    assert.ok(page.deletes.includes("ol-OL37894320W"));
    assert.ok(!page.deletes.includes("ol-OL5822028W"));
    const repaired = page.upserts.find((u) => u.id === "ol-OL5822028W");
    assert.ok(repaired, "expected AC/DC biography to be repaired in upserts");
    assert.deepEqual(repaired.fields.genres, ["Biography and memoir", "Non-fiction"]);
    assert.equal(repaired.summary, "A biography by Heather Miller (2009).");
  });

  it("emits W196 hints.parts {name, mime, durationSec, size} on LibriVox audiobooks and resolves per part", () => {
    installMockHost({
      settings: {
        enable_librivox: true,
        enable_audible_metadata: false,
        catalog_size: "compact",
      },
      httpHandler: (req) => {
        const url = req.url;
        if (url.startsWith("https://librivox.org/api/feed/audiobooks/")) {
          return {
            status: 200,
            body: JSON.stringify({
              books: [
                {
                  id: "314",
                  title: "Adventures of Sherlock Holmes",
                  description: "Twelve classic detective stories.",
                  url_iarchive: "https://archive.org/details/adventures_holmes",
                  language: "English",
                  copyright_year: "1892",
                  totaltimesecs: 5106,
                  authors: [{ first_name: "Arthur Conan", last_name: "Doyle" }],
                  genres: [{ name: "Detective Fiction" }],
                  sections: [
                    {
                      section_number: "1",
                      title: "A Scandal in Bohemia",
                      listen_url:
                        "https://www.archive.org/download/adventures_holmes/adventureholmes_01_doyle_64kb.mp3",
                      playtime: "3906",
                      readers: [{ display_name: "Kara Shallenberg" }],
                    },
                    {
                      section_number: "2",
                      title: "The Red-Headed League",
                      listen_url:
                        "https://www.archive.org/download/adventures_holmes/adventureholmes_02_doyle_64kb.mp3",
                      playtime: "1200",
                      readers: [{ display_name: "Robin Cotter" }],
                    },
                  ],
                },
              ],
            }),
          };
        }
        if (url === "https://archive.org/metadata/adventures_holmes/files") {
          return {
            status: 200,
            body: JSON.stringify({
              result: [
                { name: "adventureholmes_01_doyle_64kb.mp3", size: "31254215" },
                { name: "adventureholmes_02_doyle_64kb.mp3", size: "9601234" },
                { name: "adventures_holmes_files.xml", size: "4096" },
              ],
            }),
          };
        }
        return { status: 404, body: "{}" };
      },
    });

    const browseResp = handle({
      method: "POST",
      path: "/ether/v1/kinds/audiobooks/browse",
      body: JSON.stringify({ limit: 20 }),
    });
    assert.equal(browseResp.status, 200);
    const items = (browseResp.body as { items: KindItem[] }).items;
    const sherlock = items.find((i) => i.id === "lv-314");
    assert.ok(sherlock, "expected lv-314 in audiobooks browse");
    assert.deepEqual(sherlock.hints.parts, [
      {
        name: "A Scandal in Bohemia",
        mime: "audio/mpeg",
        durationSec: 3906,
        size: 31254215,
      },
      {
        name: "The Red-Headed League",
        mime: "audio/mpeg",
        durationSec: 1200,
        size: 9601234,
      },
    ]);

    // Resolving part 1 returns the exact part URL, MIME, durationSec, and byte size.
    const resolvePart1 = handle({
      method: "POST",
      path: "/ether/v1/kinds/audiobooks/resolve",
      body: JSON.stringify({ item: sherlock, partIndex: 1 }),
    });
    assert.equal(resolvePart1.status, 200);
    const sources = (resolvePart1.body as { sources: Array<Record<string, unknown>> }).sources;
    assert.equal(sources.length, 1);
    assert.equal(sources[0].label, "The Red-Headed League");
    assert.equal(sources[0].mime, "audio/mpeg");
    assert.equal(sources[0].durationSec, 1200);
    assert.equal(sources[0].size, 9601234);
    assert.equal(
      sources[0].url,
      "https://www.archive.org/download/adventures_holmes/adventureholmes_02_doyle_64kb.mp3",
    );

    // Hints compaction for ultra-long audiobooks preserves size and durationSec under 16 KiB.
    const hugeParts = Array.from({ length: 220 }, (_, i) => ({
      name: `Chapter ${i + 1}: A Very Long Classical Chapter Heading About Maritime Adventures`,
      mime: "audio/mpeg",
      durationSec: 600 + i,
      size: 4_800_000 + i * 1000,
    }));
    const hugeItem = entryToKindItem({
      kind: "audiobooks",
      source: "librivox",
      sourceId: "lv-99999",
      title: "The Count of Monte Cristo",
      authors: [{ name: "Alexandre Dumas", role: "Author" }],
      genres: ["Classics"],
      curated: ["Free classics"],
      parts: hugeParts,
    });
    assert.ok(JSON.stringify(hugeItem.hints).length <= 16_384, "hints must stay under 16 KiB");
    assert.equal(hugeItem.hints.parts?.length, 220);
    assert.equal(hugeItem.hints.parts?.[0]?.size, 4_800_000);
    assert.equal(hugeItem.hints.parts?.[0]?.durationSec, 600);
  });

  it("prefers English print edition cover, publisher, and year over Spanish/audio work defaults on Open Library", () => {
    installMockHost({
      settings: {
        enable_openlibrary: true,
        enable_standard_ebooks: false,
        enable_gutenberg: false,
        language: "en",
        catalog_size: "standard",
      },
      httpHandler: (req) => {
        const url = req.url;
        if (url.includes("openlibrary.org/search.json") && /Wind(%20|\+)and(%20|\+)Truth/i.test(url)) {
          return {
            status: 200,
            body: JSON.stringify({
              docs: [
                {
                  key: "/works/OL37577930W",
                  title: "Wind and Truth",
                  author_name: ["Brandon Sanderson"],
                  first_publish_year: 2024,
                  cover_i: 14838986, // Spanish Nova cover ("Viento y verdad")
                  language: ["spa", "eng"],
                  publisher: ["Nova", "Doherty Associates, LLC, Tom"],
                  edition_count: 6,
                  editions: {
                    docs: [
                      {
                        key: "/books/OL57480993M",
                        title: "Wind and Truth",
                        language: ["eng"],
                        cover_i: 14836765,
                        publisher: ["Macmillan Audio"],
                        format: ["eAudiobook"],
                        publish_year: [2024],
                      },
                    ],
                  },
                },
              ],
            }),
          };
        }
        if (url === "https://openlibrary.org/works/OL37577930W/editions.json?limit=35") {
          return {
            status: 200,
            body: JSON.stringify({
              size: 6,
              entries: [
                {
                  key: "/books/OL57480993M",
                  title: "Wind and Truth",
                  publishers: ["Macmillan Audio"],
                  physical_format: "eAudiobook",
                  publish_date: "2024-12-06",
                  covers: [14836765],
                  languages: [{ key: "/languages/eng" }],
                },
                {
                  key: "/books/OL50999999M",
                  title: "Viento y verdad",
                  publishers: ["Nova"],
                  physical_format: "Hardcover",
                  publish_date: "2024-12-09",
                  covers: [14838986],
                  languages: [{ key: "/languages/spa" }],
                },
                {
                  key: "/books/OL50789375M",
                  title: "Wind and Truth",
                  publishers: ["Doherty Associates, LLC, Tom"],
                  physical_format: "Hardcover",
                  publish_date: "2024",
                  number_of_pages: 1344,
                  covers: [14826186],
                  isbn_13: ["9781250319180"],
                  languages: [{ key: "/languages/eng" }],
                },
              ],
            }),
          };
        }
        if (url.includes("openlibrary.org/search.json") && /Rhythm(%20|\+)of(%20|\+)War/i.test(url)) {
          return {
            status: 200,
            body: JSON.stringify({
              docs: [
                {
                  key: "/works/OL20842226W",
                  title: "Rhythm of War",
                  author_name: ["Brandon Sanderson"],
                  first_publish_year: 2011, // bogus work year in OL
                  cover_i: 14658361,
                  language: ["por", "spa", "eng"],
                  publisher: ["Trama", "Tor Fantasy"],
                  edition_count: 15,
                },
              ],
            }),
          };
        }
        if (url === "https://openlibrary.org/works/OL20842226W/editions.json?limit=35") {
          return {
            status: 200,
            body: JSON.stringify({
              size: 15,
              entries: [
                {
                  key: "/books/OL30000000M",
                  title: "Rhythm of War",
                  publishers: ["Tor Fantasy"],
                  physical_format: "Hardcover",
                  publish_date: "2020",
                  number_of_pages: 1232,
                  covers: [14658361],
                  isbn_13: ["9780765326386"],
                  languages: [{ key: "/languages/eng" }],
                },
              ],
            }),
          };
        }
        return { status: 200, body: JSON.stringify({ works: [], docs: [] }) };
      },
    });

    const resp = handle({
      method: "POST",
      path: "/ether/v1/kinds/books/browse",
      body: JSON.stringify({ limit: 50 }),
    });
    assert.equal(resp.status, 200);
    const items = (resp.body as { items: KindItem[] }).items;

    const wat = items.find((i) => i.id === "ol-OL37577930W");
    assert.ok(wat, "expected Wind and Truth in catalog");
    assert.equal(wat.art?.[0]?.url, "https://covers.openlibrary.org/b/id/14826186-L.jpg");
    assert.equal(wat.fields.publisher, "Doherty Associates, LLC, Tom");
    assert.equal(wat.fields.isbn, "9781250319180");
    assert.equal(wat.fields.series, "The Stormlight Archive");
    assert.equal(wat.index, 5);

    const row = items.find((i) => i.id === "ol-OL20842226W");
    assert.ok(row, "expected Rhythm of War in catalog");
    assert.equal(row.year, 2020);
    assert.equal(row.fields.publisher, "Tor Fantasy");
    assert.equal(row.fields.isbn, "9780765326386");
    assert.equal(row.index, 4);
  });
});

describe("1.0.6 ported matching rules (1.0.10 fixes)", () => {
  const tanaFrenchBook: KindItem = entryToKindItem({
    kind: "books",
    source: "openlibrary",
    sourceId: "ol-OL8193506W",
    title: "In the Woods",
    year: 2007,
    authors: [{ name: "Tana French", role: "Author" }],
    series: "Dublin Murder Squad",
    seriesIndex: 1,
    seriesNumber: "1",
    genres: ["Mystery and thriller"],
    curated: [],
    language: "English",
    format: "epub",
  });

  const duneBook: KindItem = entryToKindItem({
    kind: "books",
    source: "openlibrary",
    sourceId: "ol-OL893415W",
    title: "Dune",
    year: 1965,
    authors: [{ name: "Frank Herbert", role: "Author" }],
    series: "Dune",
    seriesIndex: 1,
    seriesNumber: "1",
    genres: ["Science fiction"],
    curated: [],
    language: "English",
    format: "epub",
  });

  const prideBook: KindItem = entryToKindItem({
    kind: "books",
    source: "openlibrary",
    sourceId: "ol-OL66554W",
    title: "Pride and Prejudice",
    year: 1813,
    authors: [{ name: "Jane Austen", role: "Author" }],
    genres: ["Classics", "Romance"],
    curated: [],
    language: "English",
    format: "epub",
  });

  const lotrBook: KindItem = entryToKindItem({
    kind: "books",
    source: "openlibrary",
    sourceId: "ol-OL27448W",
    title: "The Lord of the Rings",
    year: 1954,
    authors: [{ name: "J.R.R. Tolkien", role: "Author" }],
    genres: ["Fantasy"],
    curated: [],
    language: "English",
    format: "epub",
  });

  const wayOfKingsBook: KindItem = entryToKindItem({
    kind: "books",
    source: "openlibrary",
    sourceId: "ol-OL15358691W",
    title: "The Way of Kings",
    year: 2010,
    authors: [{ name: "Brandon Sanderson", role: "Author" }],
    series: "The Stormlight Archive",
    seriesIndex: 1,
    seriesNumber: "1",
    genres: ["Fantasy"],
    curated: [],
    language: "English",
    format: "epub",
  });

  it("extracts series from hints and fields in extractTargetMeta", () => {
    assert.equal(extractTargetMeta(wayOfKingsBook).series, "The Stormlight Archive");
    const fieldsOnly: KindItem = {
      ...wayOfKingsBook,
      hints: { ...wayOfKingsBook.hints, series: undefined },
      fields: { ...wayOfKingsBook.fields, series: "The Stormlight Archive" },
    };
    assert.equal(extractTargetMeta(fieldsOnly).series, "The Stormlight Archive");
  });

  it("does not reject authors or narrators whose names match FOREIGN_RE (e.g. Tana French, Dawn French)", () => {
    const ok1 = scoreCandidate(tanaFrenchBook, {
      title: "Tana French - In the Woods (2007) Retail EPUB",
      size: 1_800_000,
    });
    assert.equal(ok1.rejected, false, `unexpected reject: ${ok1.reasons.join("; ")}`);
    assert.ok(ok1.score >= 0.75, `expected high score, got ${ok1.score}`);

    const ok2 = scoreCandidate(tanaFrenchBook, {
      title: "French, Tana - In the Woods (2007) EPUB",
      size: 1_800_000,
    });
    assert.equal(ok2.rejected, false, `unexpected reject: ${ok2.reasons.join("; ")}`);

    const ok3 = scoreCandidate(tanaFrenchBook, {
      title: "Tana.French.In.the.Woods.2007.EPUB",
      size: 1_800_000,
    });
    assert.equal(ok3.rejected, false, `unexpected reject: ${ok3.reasons.join("; ")}`);

    const ok4 = scoreCandidate(tanaFrenchBook, {
      title: "In the Woods - French.epub",
      size: 1_800_000,
    });
    assert.equal(ok4.rejected, false, `unexpected reject: ${ok4.reasons.join("; ")}`);

    // Foreign edition of a Tana French book is STILL rejected.
    const german = scoreCandidate(tanaFrenchBook, {
      title: "Tana French - In the Woods (German) EPUB",
      size: 1_800_000,
    });
    assert.equal(german.rejected, true);
    assert.ok(german.reasons.some((r) => r.includes("other language (german)")));

    const frenchEd = scoreCandidate(tanaFrenchBook, {
      title: "Tana French - In the Woods (French Edition) EPUB",
      size: 1_800_000,
    });
    assert.equal(frenchEd.rejected, true);
    assert.ok(frenchEd.reasons.some((r) => r.includes("other language (french)")));

    const francaisEd = scoreCandidate(tanaFrenchBook, {
      title: "Tana French - In the Woods [Français] EPUB",
      size: 1_800_000,
    });
    assert.equal(francaisEd.rejected, true);
    assert.ok(francaisEd.reasons.some((r) => r.includes("other language (francais)")));

    // Narrator with surname matching FOREIGN_RE is also preserved.
    const narratedAudio = entryToKindItem({
      kind: "audiobooks",
      source: "audible",
      sourceId: "aud-B00TEST999",
      title: "In the Woods",
      year: 2007,
      authors: [{ name: "Test Author", role: "Author" }],
      narrators: [{ name: "Dawn French", role: "Narrator" }],
      genres: ["Mystery and thriller"],
      curated: [],
      durationSec: 36_000,
      unabridged: true,
      language: "English",
      format: "m4b",
    });
    const okNarr = scoreCandidate(narratedAudio, {
      title: "Test Author - In the Woods [Dawn French] Unabridged M4B",
      size: 280_000_000,
    });
    assert.equal(okNarr.rejected, false, `unexpected reject: ${okNarr.reasons.join("; ")}`);
  });

  it("folds diacritics when rejecting foreign language releases and allows language words in target title", () => {
    for (const [label, expectedLang] of [
      ["Frank Herbert - Dune (Español) EPUB", "espanol"],
      ["Frank Herbert - Dune [Français] EPUB", "francais"],
      ["Frank Herbert - Dune (Português) EPUB", "portugues"],
      ["Frank Herbert - Dune (Deutsch) EPUB", "deutsch"],
    ]) {
      const res = scoreCandidate(duneBook, { title: label, size: 2_000_000 });
      assert.equal(res.rejected, true, `expected ${label} to be rejected`);
      assert.ok(
        res.reasons.some((r) => r.includes(`other language (${expectedLang})`)),
        `expected reason other language (${expectedLang}), got ${res.reasons.join("; ")}`,
      );
    }

    // Target title itself containing a language word is allowed, but another language is still rejected.
    const frenchTitleBook = entryToKindItem({
      kind: "books",
      source: "openlibrary",
      sourceId: "ol-OLFLW1W",
      title: "The French Lieutenant's Woman",
      year: 1969,
      authors: [{ name: "John Fowles", role: "Author" }],
      genres: ["Literary fiction"],
      curated: [],
      language: "English",
      format: "epub",
    });
    const okTitle = scoreCandidate(frenchTitleBook, {
      title: "John Fowles - The French Lieutenant's Woman (1969) EPUB",
      size: 1_500_000,
    });
    assert.equal(okTitle.rejected, false);

    const spanishCopy = scoreCandidate(frenchTitleBook, {
      title: "John Fowles - The French Lieutenant's Woman (Español) EPUB",
      size: 1_500_000,
    });
    assert.equal(spanishCopy.rejected, true);
    assert.ok(spanishCopy.reasons.some((r) => r.includes("other language (espanol)")));

    // Non-English target item does not reject matching-language releases.
    const spanishTarget: KindItem = {
      ...duneBook,
      fields: { ...duneBook.fields, language: "Spanish" },
      hints: { ...duneBook.hints, language: "Spanish" },
    };
    const okSpanish = scoreCandidate(spanishTarget, {
      title: "Frank Herbert - Dune (Español) EPUB",
      size: 2_000_000,
    });
    assert.equal(okSpanish.rejected, false);
  });

  it("recognizes subtitles for titles containing stopwords while still penalizing spin-offs and extra words", () => {
    // Pride and Prejudice (contains stopword "and"): subtitle must NOT be penalized.
    const prideSub = scoreCandidate(prideBook, {
      title: "Jane Austen - Pride and Prejudice: A Romantic Classic (EPUB)",
      size: 1_400_000,
    });
    assert.equal(prideSub.rejected, false);
    assert.ok(
      !prideSub.reasons.some((r) => r.startsWith("different title")),
      `unexpected different-title penalty: ${prideSub.reasons.join("; ")}`,
    );
    assert.ok(prideSub.score >= 0.75, `expected >= 0.75, got ${prideSub.score}`);

    // Pride and Prejudice and Zombies: NOT a subtitle -> must be penalized below 0.65.
    const zombies = scoreCandidate(prideBook, {
      title: "Jane Austen - Pride and Prejudice and Zombies (2009) EPUB",
      size: 1_400_000,
    });
    assert.ok(
      zombies.reasons.some((r) => r.includes("different title (extra: zombies)")),
      `expected zombies penalty, got ${zombies.reasons.join("; ")}`,
    );
    assert.ok(zombies.score < 0.65, `expected zombies score < 0.65, got ${zombies.score}`);

    // The Lord of the Rings (contains stopwords "the", "of", "the"): subtitle recognized with or without leading "The".
    const lotrSub = scoreCandidate(lotrBook, {
      title: "J.R.R. Tolkien - The Lord of the Rings: One Volume Illustrated (EPUB)",
      size: 4_500_000,
    });
    assert.ok(!lotrSub.reasons.some((r) => r.startsWith("different title")));
    assert.ok(lotrSub.score >= 0.75);

    const lotrNoThe = scoreCandidate(lotrBook, {
      title: "J.R.R. Tolkien - Lord of the Rings: Deluxe Edition (EPUB)",
      size: 4_500_000,
    });
    assert.ok(!lotrNoThe.reasons.some((r) => r.startsWith("different title")));
    assert.ok(lotrNoThe.score >= 0.75);

    const lotrHistory = scoreCandidate(lotrBook, {
      title: "J.R.R. Tolkien - The History of the Lord of the Rings (EPUB)",
      size: 4_500_000,
    });
    assert.ok(lotrHistory.reasons.some((r) => r.includes("different title (extra: history)")));
    assert.ok(lotrHistory.score < 0.65);

    // Princess of Dune for Dune: penalized even when surname matches (Brian Herbert).
    const princess = scoreCandidate(duneBook, {
      title: "Brian Herbert - Princess of Dune (2023) EPUB",
      size: 2_200_000,
    });
    assert.ok(princess.reasons.some((r) => r.includes("different title (extra: princess)")));
    assert.ok(princess.score < 0.65, `expected Princess of Dune < 0.65, got ${princess.score}`);

    // Series words in release title are allowed via target.series (extractTargetMeta bug fix).
    const withSeries = scoreCandidate(wayOfKingsBook, {
      title: "Brandon Sanderson - The Stormlight Archive 01 The Way of Kings (2010) EPUB",
      size: 3_500_000,
    });
    assert.ok(
      !withSeries.reasons.some((r) => r.startsWith("different title")),
      `series words should be allowed: ${withSeries.reasons.join("; ")}`,
    );
    assert.ok(withSeries.score >= 0.75);

    // Authorless segmented release is penalized by -0.2 and rejected.
    const authorless = scoreCandidate(duneBook, {
      title: "Unknown Uploader - Dune (1965) EPUB",
      size: 2_200_000,
    });
    assert.ok(authorless.reasons.includes("author not in release name"));
    assert.equal(authorless.rejected, true);
  });
});

describe("1.0.6 audiobook duplicate collapse & canonicalWorkTitle (1.0.8 fixes)", () => {
  const defaultSettings = {
    hardcoverToken: "",
    enableOpenLibrary: false,
    enableAudibleMetadata: false,
    enableStandardEbooks: false,
    enableLibriVox: false,
    enableGutenberg: false,
    language: "en" as const,
    catalogSize: "standard" as const,
    ebookCategories: "7000,7020",
    audiobookCategories: "3030",
    preferUnabridged: true,
    preferCached: true,
    contactEmail: "",
    enableManga: false,
    mangaTitles: 0,
    mangaOrder: "popular",
    includeAdultManga: false,
    enableMangaUpdates: false,
    volumesPerSeries: 0,
    metronUser: "",
    metronPassword: "",
    comicSeries: [] as string[],
    comicNewWeeks: 0,
    comicsCategories: "7030",
  };

  const mkAudio = (
    id: string,
    title: string,
    opts: {
      author?: string;
      narrators?: string[];
      hasParts?: boolean;
      rating?: number;
      series?: string;
      index?: number;
    } = {},
  ): KindItem => ({
    id,
    level: "audiobook",
    title,
    rating: opts.rating ?? 8.2,
    index: opts.index,
    playable: true,
    etag: `etag-${id}`,
    fields: {
      authors: [{ name: opts.author ?? "Jane Austen", role: "Author" }],
      narrators: (opts.narrators || []).map((name) => ({ name, role: "Narrator" })),
      ...(opts.series ? { series: opts.series } : {}),
    },
    hints: {
      kind: "audiobooks",
      source: id.startsWith("lv-") ? "librivox" : "audible",
      sourceId: id,
      title,
      authors: [opts.author ?? "Jane Austen"],
      narrators: opts.narrators,
      ...(opts.series ? { series: opts.series } : {}),
      ...(opts.hasParts
        ? { parts: [{ name: "Chapter 1", mime: "audio/mpeg", durationSec: 900, size: 7_200_000 }] }
        : {}),
    },
  });

  it("strips recording variant suffixes in canonicalWorkTitle", () => {
    assert.equal(canonicalWorkTitle("Pride and Prejudice (Version 2)"), "pride and prejudice");
    assert.equal(canonicalWorkTitle("Frankenstein (Dramatic Reading)"), "frankenstein");
    assert.equal(canonicalWorkTitle("Dune (Full Cast)"), "dune");
    assert.equal(canonicalWorkTitle("Dracula (Multi-Cast)"), "dracula");
    assert.equal(canonicalWorkTitle("Dracula (Multicast)"), "dracula");
    assert.equal(canonicalWorkTitle("The Hobbit (Solo Reading)"), "hobbit");
  });

  it("keeps a stored audiobook with playable parts over a fresh metadata-only duplicate and merges narrators", () => {
    const storedWithParts = mkAudio("lv-100", "Pride and Prejudice", {
      narrators: ["Karen Savage"],
      hasParts: true,
      rating: 8.0,
      series: "Austen Classics",
      index: 1,
    });
    const freshMetadataOnly = mkAudio("aud-100", "Pride and Prejudice", {
      narrators: ["Rosamund Pike"],
      hasParts: false,
      rating: 9.6,
      series: "Austen Classics",
      index: 1,
    });

    installMockHost({
      storedItems: {
        audiobooks: [
          storedWithParts,
          freshMetadataOnly,
          mkAudio("lv-k1", "Emma", { hasParts: true }),
          mkAudio("lv-k2", "Persuasion", { hasParts: true }),
          mkAudio("lv-k3", "Sense and Sensibility", { hasParts: true }),
          mkAudio("lv-k4", "Mansfield Park", { hasParts: true }),
        ],
      },
    });

    const res = reconcileStoredCatalog("audiobooks", [freshMetadataOnly], defaultSettings);
    assert.ok(!res.deletes.includes("lv-100"), "stored copy with parts must not be deleted");
    assert.ok(res.suppressedFreshIds.includes("aud-100"), "metadata-only fresh copy must be suppressed");
    assert.ok(res.deletes.includes("aud-100"), "already-stored metadata-only copy should be deleted");

    const updated = res.extraUpserts.find((u) => u.id === "lv-100");
    assert.ok(updated, "stored keeper should be upserted with merged narrators");
    assert.deepEqual(
      (updated.fields.narrators as Array<{ name: string }>).map((n) => n.name),
      ["Karen Savage", "Rosamund Pike"],
    );
    assert.deepEqual(updated.hints.narrators, ["Karen Savage", "Rosamund Pike"]);
    assert.notEqual(updated.etag, "etag-lv-100");
  });

  it("preserves merged narrators when the winning keeper is fresh and caps narrators at 8", () => {
    const freshKeeper = mkAudio("lv-200", "Frankenstein", {
      author: "Mary Shelley",
      narrators: ["Cori Samuel"],
      hasParts: true,
    });
    const storedDup1 = mkAudio("lv-201", "Frankenstein (Version 2)", {
      author: "Mary Shelley",
      narrators: ["Thomas Copeland", "Narrator 3", "Narrator 4", "Narrator 5"],
      hasParts: true,
    });
    const storedDup2 = mkAudio("lv-202", "Frankenstein (Dramatic Reading)", {
      author: "Mary Shelley",
      narrators: ["Narrator 6", "Narrator 7", "Narrator 8", "Narrator 9", "Narrator 10"],
      hasParts: true,
    });

    installMockHost({
      storedItems: {
        audiobooks: [
          storedDup1,
          storedDup2,
          mkAudio("lv-a", "Dracula", { author: "Bram Stoker", hasParts: true }),
          mkAudio("lv-b", "Moby Dick", { author: "Herman Melville", hasParts: true }),
          mkAudio("lv-c", "Treasure Island", { author: "Robert Louis Stevenson", hasParts: true }),
          mkAudio("lv-d", "Jane Eyre", { author: "Charlotte Bronte", hasParts: true }),
          mkAudio("lv-e", "Wuthering Heights", { author: "Emily Bronte", hasParts: true }),
        ],
      },
    });

    const res = reconcileStoredCatalog("audiobooks", [freshKeeper], defaultSettings);
    assert.ok(res.deletes.includes("lv-201"));
    assert.ok(res.deletes.includes("lv-202"));
    assert.ok(!res.deletes.includes("lv-200"));

    const updatedFresh = res.extraUpserts.find((u) => u.id === "lv-200");
    assert.ok(updatedFresh, "fresh keeper with merged narrators must be included in extraUpserts");
    const narratorNames = (updatedFresh.fields.narrators as Array<{ name: string }>).map(
      (n) => n.name,
    );
    assert.equal(narratorNames.length, 8);
    assert.equal(narratorNames[0], "Cori Samuel");
    assert.equal(narratorNames[1], "Thomas Copeland");
    assert.deepEqual(updatedFresh.hints.narrators, narratorNames);
    assert.notEqual(updatedFresh.etag, "etag-lv-200");
  });

  it("does not collapse multi-part split titles (Vol. 1 / Vol. 2, Part 1 / Part 2)", () => {
    const vol1 = mkAudio("lv-301", "Short Stories Vol. 1", {
      author: "Anton Chekhov",
      narrators: ["Reader A"],
      hasParts: true,
    });
    const vol2 = mkAudio("lv-302", "Short Stories Vol. 2", {
      author: "Anton Chekhov",
      narrators: ["Reader B"],
      hasParts: true,
    });
    const part1 = mkAudio("lv-303", "Don Quixote, Part 1", {
      author: "Miguel de Cervantes",
      narrators: ["Reader C"],
      hasParts: true,
    });
    const part2 = mkAudio("lv-304", "Don Quixote, Part 2", {
      author: "Miguel de Cervantes",
      narrators: ["Reader D"],
      hasParts: true,
    });

    installMockHost({
      storedItems: {
        audiobooks: [vol1, vol2, part1, part2],
      },
    });

    const res = reconcileStoredCatalog("audiobooks", [], defaultSettings);
    assert.deepEqual(res.deletes, []);
  });

  it("applies fresh keeper merged narrators and suppresses defeated fresh duplicates across /changes pagination", () => {
    const freshKeeper = mkAudio("lv-500", "Frankenstein", {
      author: "Mary Shelley",
      narrators: ["Cori Samuel"],
      hasParts: true,
    });
    const freshDefeated = mkAudio("aud-600", "Pride and Prejudice", {
      author: "Jane Austen",
      narrators: ["Rosamund Pike"],
      hasParts: false,
      rating: 9.5,
    });
    const storedDup = mkAudio("lv-501", "Frankenstein (Version 2)", {
      author: "Mary Shelley",
      narrators: ["Thomas Copeland"],
      hasParts: true,
    });
    const storedWithParts = mkAudio("lv-600", "Pride and Prejudice", {
      author: "Jane Austen",
      narrators: ["Karen Savage"],
      hasParts: true,
    });

    const state = installMockHost({
      settings: {
        enable_audible_metadata: false,
        enable_librivox: false,
        catalog_size: "standard",
        language: "en",
      },
      storedItems: {
        audiobooks: [
          storedDup,
          storedWithParts,
          mkAudio("lv-x1", "Emma", { author: "Jane Austen", hasParts: true }),
          mkAudio("lv-x2", "Dracula", { author: "Bram Stoker", hasParts: true }),
          mkAudio("lv-x3", "Moby Dick", { author: "Herman Melville", hasParts: true }),
        ],
      },
    });

    // Seed catalog cache so buildCatalogItems returns our controlled fresh items on every page.
    // Use an expired v6 cursor (>3h old) so /changes runs reconciliation + multi-page pagination
    // without clearing the seeded cache.
    const cacheKey = "cat3:audiobooks:en:standard:hc0:10100";
    state.kv.set(
      `c:${cacheKey}`,
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, v: [freshKeeper, freshDefeated] }),
    );

    // Page with limit=1 to force multi-page sync:<ts>:<offset> pagination.
    const p1 = handle({
      method: "POST",
      path: "/ether/v1/kinds/audiobooks/changes",
      body: JSON.stringify({ cursor: "v6:1700000000", limit: 1 }),
    });
    assert.equal(p1.status, 200);
    const b1 = p1.body as {
      upserts: KindItem[];
      deletes: string[];
      nextCursor: string;
      complete: boolean;
    };
    assert.equal(b1.complete, false);
    assert.ok(b1.nextCursor.startsWith("sync:"));
    assert.ok(b1.deletes.includes("lv-501"));

    const p2 = handle({
      method: "POST",
      path: "/ether/v1/kinds/audiobooks/changes",
      body: JSON.stringify({ cursor: b1.nextCursor, limit: 1 }),
    });
    assert.equal(p2.status, 200);
    const b2 = p2.body as { upserts: KindItem[]; nextCursor: string; complete: boolean };
    assert.equal(b2.complete, true);
    assert.ok(b2.nextCursor.startsWith("v6:"));

    const allUpserted = [...b1.upserts, ...b2.upserts];
    const ids = allUpserted.map((u) => u.id);
    assert.deepEqual(ids, ["lv-500", "lv-600"]);
    assert.deepEqual(
      (allUpserted[0].fields.narrators as Array<{ name: string }>).map((n) => n.name),
      ["Cori Samuel", "Thomas Copeland"],
    );
    assert.deepEqual(
      (allUpserted[1].fields.narrators as Array<{ name: string }>).map((n) => n.name),
      ["Karen Savage", "Rosamund Pike"],
    );
  });
});

describe("Comics & Manga: series cards with volumes inside, strict volume matching", () => {
  // Two AniList titles: a 3-volume manga and a one-shot with no volume count.
  const anilistPage = {
    data: {
      Page: {
        pageInfo: { hasNextPage: false },
        media: [
          {
            id: 53390,
            title: { romaji: "Shingeki no Kyojin", english: "Attack on Titan" },
            synonyms: [],
            countryOfOrigin: "JP",
            status: "FINISHED",
            volumes: 3,
            startDate: { year: 2009 },
            genres: ["Action"],
            coverImage: { extraLarge: "https://s4.anilist.co/file/aot.jpg" },
            description: "Walls.",
            averageScore: 84,
            isAdult: false,
            staff: { edges: [{ role: "Story & Art", node: { name: { full: "Hajime Isayama" } } }] },
          },
          {
            id: 1,
            title: { romaji: "Hitori", english: null },
            synonyms: [],
            countryOfOrigin: "KR",
            status: "FINISHED",
            volumes: null,
            startDate: { year: 2020 },
            genres: [],
            coverImage: {},
            description: "",
            averageScore: 0,
            isAdult: false,
            staff: { edges: [] },
          },
        ],
      },
    },
  };

  const call = (path: string, body: unknown) => {
    const resp = handle({ method: "POST", path, headers: {}, body: JSON.stringify(body) });
    const raw = resp.body as unknown;
    return { status: resp.status, body: (typeof raw === "string" ? JSON.parse(raw) : raw) as any };
  };

  beforeEach(() => {
    installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: false, manga_titles: 20 },
      httpHandler: (req) =>
        req.url.includes("graphql.anilist.co")
          ? { status: 200, body: JSON.stringify(anilistPage) }
          : { status: 404, body: "" },
    });
  });

  it("lists one series card per title at the top level and its volumes inside", () => {
    const top = call("/ether/v1/kinds/comics/browse", { limit: 50 });
    assert.equal(top.status, 200);
    const series = top.body.items as ComicsItem[];
    assert.deepEqual(
      series.map((s) => [s.id, s.level, s.title, s.childCount]),
      [
        ["al53390", "series", "Attack on Titan", 3],
        ["al1", "series", "Hitori", 1],
      ],
    );
    assert.ok(series.every((s) => !s.playable));

    const vols = call("/ether/v1/kinds/comics/browse", { parentId: "al53390", limit: 50 }).body
      .items as ComicsItem[];
    assert.deepEqual(
      vols.map((v) => [v.id, v.level, v.parentId, v.title, v.playable]),
      [
        ["al53390-v1", "volume", "al53390", "Attack on Titan Vol. 1", true],
        ["al53390-v2", "volume", "al53390", "Attack on Titan Vol. 2", true],
        ["al53390-v3", "volume", "al53390", "Attack on Titan Vol. 3", true],
      ],
    );

    // A title without a volume count is one book inside its series card.
    const one = call("/ether/v1/kinds/comics/browse", { parentId: "al1", limit: 50 }).body
      .items as ComicsItem[];
    assert.deepEqual(one.map((v) => [v.id, v.title]), [["al1-v1", "Hitori"]]);

    assert.equal(call("/ether/v1/kinds/comics/items/al53390", {}).body.title, "Attack on Titan");
    assert.equal(
      call("/ether/v1/kinds/comics/items/al53390-v2", {}).body.title,
      "Attack on Titan Vol. 2",
    );
  });

  it("accepts only the wanted volume of the wanted series", () => {
    const vols = call("/ether/v1/kinds/comics/browse", { parentId: "al53390", limit: 50 }).body
      .items as ComicsItem[];
    const v2 = vols[1];
    const cases: Array<[string, string]> = [
      ["Attack on Titan v02 (2012) (Digital) (danke-Empire).cbz", ""],
      ["Attack on Titan Vol. 2 (Digital)", ""],
      ["Attack on Titan 002 (Digital).cbz", ""],
      ["Attack on Titan - Before the Fall v02 (2017) (Digital).cbz", "volume number missing"],
      ["Attack on Titan Colossal Edition v02 (Digital)", "volume number missing"],
      ["Attack on Titan v02-v05 (Digital)", "several volumes"],
      ["Attack on Titan v03 (Digital).cbz", "different volume (3)"],
      ["Attack on Titan c008 (Digital)", "chapter release, not a volume"],
      ["Spoof Attack on Titan v02 (Digital)", "series title does not match"],
      ["Kodansha.-.Attack.On.Titan.02.2021.Hybrid.Comic.eBook-BitBook", ""],
      ["Kodansha.-.Attack.On.Titan.Before.The.Fall.02.2021.Hybrid.Comic.eBook-BitBook", "volume number missing"],
      ["Kodansha.-.Attack.On.Titan.03.2021.Hybrid.Comic.eBook-BitBook", "different volume (3)"],
    ];
    for (const [name, why] of cases) {
      assert.equal(comicsMatch(v2, name), why, name);
    }
    const best = comicsScore(v2, { title: cases[0][0], nzbUrl: "https://ix.test/1" });
    assert.equal(best.rejected, false);
    assert.ok(best.score > 0.9);
    assert.equal(comicsScore(v2, { title: cases[3][0] }).rejected, true);
  });

  it("searches the comics category and ranks the right volume first", () => {
    const queries: Array<{ query: string; category?: string }> = [];
    installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: false, manga_titles: 20 },
      httpHandler: (req) =>
        req.url.includes("graphql.anilist.co")
          ? { status: 200, body: JSON.stringify(anilistPage) }
          : { status: 404, body: "" },
      sourcesHandler: (q) => {
        if (q.kind === "indexer_search") {
          queries.push({ query: String(q.query), category: q.category as string | undefined });
          return [
            { title: "Attack on Titan - Before the Fall v02 (2017) (Digital).cbz", nzbUrl: "https://ix.test/a", size: 9e7 },
            { title: "Attack on Titan v02 (2012) (Digital) (danke-Empire).cbz", nzbUrl: "https://ix.test/b", size: 2e8 },
          ];
        }
        return [];
      },
    });
    const vols = call("/ether/v1/kinds/comics/browse", { parentId: "al53390", limit: 50 }).body
      .items as ComicsItem[];
    const m = call("/ether/v1/kinds/comics/match", {
      item: vols[1],
      candidates: [
        { title: "Attack on Titan - Before the Fall v02 (2017) (Digital).cbz", nzbUrl: "https://ix.test/a" },
        { title: "Attack on Titan v02 (2012) (Digital) (danke-Empire).cbz", nzbUrl: "https://ix.test/b" },
      ],
    }).body.matches as Array<{ candidateRef: string; score: number }>;
    assert.ok(m[0].score > 0.9);
    assert.equal(m[1].score, 0);
    call("/ether/v1/kinds/comics/resolve", { item: vols[1] });
    assert.ok(queries.length > 0);
    assert.ok(queries.every((q) => q.category === "7030"), JSON.stringify(queries));
  });

  it("keeps searching when the first query finds only rejected releases", () => {
    const asked: string[] = [];
    installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: false, manga_titles: 20 },
      httpHandler: (req) =>
        req.url.includes("graphql.anilist.co")
          ? { status: 200, body: JSON.stringify(anilistPage) }
          : { status: 404, body: "" },
      sourcesHandler: (q) => {
        if (q.kind !== "indexer_search") return [];
        asked.push(String(q.query));
        // "v02" finds only the spin-off; the publisher release answers "Series 2".
        if (String(q.query).endsWith("v02")) {
          return [1, 2, 3].map((n) => ({
            title: `Attack on Titan - Before the Fall v02 (2017) (Digital) (r${n}).cbz`,
            infoHash: String(n).repeat(40),
          }));
        }
        if (String(q.query).endsWith(" 2")) {
          return [
            { title: "Kodansha.-.Attack.On.Titan.02.2021.Hybrid.Comic.eBook-BitBook", infoHash: "c".repeat(40) },
          ];
        }
        return [];
      },
    });
    const vols = call("/ether/v1/kinds/comics/browse", { parentId: "al53390", limit: 50 }).body
      .items as ComicsItem[];
    call("/ether/v1/kinds/comics/resolve", { item: vols[1] });
    assert.ok(asked.length >= 2, `only searched ${JSON.stringify(asked)}`);
    assert.ok(asked.includes("Attack on Titan 2"), JSON.stringify(asked));
  });

  it("drops a cached pick the current matcher rejects and searches again", () => {
    let searched = 0;
    installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: false, manga_titles: 20 },
      httpHandler: (req) =>
        req.url.includes("graphql.anilist.co")
          ? { status: 200, body: JSON.stringify(anilistPage) }
          : { status: 404, body: "" },
      sourcesHandler: (q) => {
        if (q.kind === "indexer_search") {
          searched++;
          return [
            { title: "Attack on Titan v02 (2012) (Digital) (danke-Empire).cbz", infoHash: "b".repeat(40), size: 2e8 },
          ];
        }
        return [];
      },
    });
    const vols = call("/ether/v1/kinds/comics/browse", { parentId: "al53390", limit: 50 }).body
      .items as ComicsItem[];
    // A pick an older matcher made and cached: the spin-off series.
    storePreparedSources(
      `src:volume:${vols[1].id}`,
      [
        {
          id: "old",
          label: "CBZ",
          pattern: "release",
          mime: "application/vnd.comicbook+zip",
          release: {
            infoHash: "a".repeat(40),
            candidate: { title: "Attack on Titan - Before the Fall v02 (2017) (Digital).cbz", infoHash: "a".repeat(40) },
          },
        },
      ],
      1800,
    );
    const res = call("/ether/v1/kinds/comics/resolve", { item: vols[1] }).body as {
      sources: Array<{ release?: { candidate?: { title?: string } } }>;
    };
    assert.ok(searched > 0, "the stale pick was reused instead of searching again");
    assert.ok(
      res.sources.every((x) => !/Before the Fall/.test(x.release?.candidate?.title || "")),
      JSON.stringify(res.sources),
    );
  });
});


describe("Comics & Manga: review fixes", () => {
  const call = (path: string, body: unknown) => {
    const resp = handle({ method: "POST", path, headers: {}, body: JSON.stringify(body) });
    const raw = resp.body as unknown;
    return { status: resp.status, body: (typeof raw === "string" ? JSON.parse(raw) : raw) as any };
  };
  const manga = (id: number, title: string, volumes: number | null) => ({
    id,
    title: { romaji: title, english: title },
    synonyms: [],
    countryOfOrigin: "JP",
    status: volumes ? "FINISHED" : "RELEASING",
    volumes,
    chapters: null,
    startDate: { year: 2010 },
    genres: ["Action"],
    coverImage: { large: `https://img.test/${id}.jpg` },
    description: "x".repeat(900),
    averageScore: 80,
    isAdult: false,
    staff: { edges: [] },
  });

  it("encodes Metron credentials without btoa", () => {
    const g = globalThis as unknown as { btoa?: (s: string) => string };
    for (const s of ["", "a", "ab", "abc", "user:pässwörd", "日本:漫画"]) {
      const want = g.btoa ? g.btoa(String.fromCharCode(...new TextEncoder().encode(s))) : "";
      assert.equal(base64Utf8(s), want, s);
    }
    assert.equal(comicsMetronAuthHeader("me", "pw"), "Basic bWU6cHc=");
    // The hosted runtime has no btoa: the encoder must not need it.
    const saved = g.btoa;
    delete g.btoa;
    try {
      assert.equal(base64Utf8("metron:pässwörd"), "bWV0cm9uOnDDpHNzd8O2cmQ=");
    } finally {
      g.btoa = saved;
    }
  });

  it("stores a large catalog in chunks under the 256 KiB value cap and builds one series' children", () => {
    const all = Array.from({ length: 1000 }, (_, n) => manga(n + 1, `Series ${n + 1}`, 3));
    let anilistCalls = 0;
    const state = installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: false, manga_titles: 1000 },
      httpHandler: (req) => {
        if (!req.url.includes("graphql.anilist.co")) return { status: 404, body: "" };
        anilistCalls++;
        const page = JSON.parse(String(req.body)).variables.page as number;
        const media = all.slice((page - 1) * 50, page * 50);
        return {
          status: 200,
          body: JSON.stringify({ data: { Page: { pageInfo: { hasNextPage: page < 20 }, media } } }),
        };
      },
    });
    const top = call("/ether/v1/kinds/comics/browse", { limit: 200 });
    assert.equal(top.status, 200);
    assert.equal(top.body.total, 1000);
    for (const [k, v] of state.kv) assert.ok(v.length < 256 * 1024, `${k} is ${v.length} bytes`);
    const chunks = [...state.kv.keys()].filter((k) => /comics:cat:[^:]+:m\d+$/.test(k));
    assert.ok(chunks.length > 1, `expected several catalog chunks, got ${chunks.length}`);

    const before = anilistCalls;
    const kids = call("/ether/v1/kinds/comics/browse", { parentId: "al999", limit: 50 }).body.items as any[];
    assert.deepEqual(
      kids.map((k) => k.id),
      ["al999-v1", "al999-v2", "al999-v3"],
    );
    assert.equal(anilistCalls, before, "children of a stored catalog made a request");
    assert.equal(call("/ether/v1/kinds/comics/items/al999-v2", {}).body.title, "Series 999 Vol. 2");
  });

  it("a quick build uses MangaUpdates volume counts earlier syncs stored", () => {
    let muCalls = 0;
    const state = installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: true, manga_titles: 20 },
      httpHandler: (req) => {
        if (req.url.includes("graphql.anilist.co")) {
          return {
            status: 200,
            body: JSON.stringify({
              data: { Page: { pageInfo: { hasNextPage: false }, media: [manga(7, "Ongoing Saga", null)] } },
            }),
          };
        }
        if (req.url.includes("mangaupdates")) {
          muCalls++;
          if (req.url.endsWith("/series/search"))
            return { status: 200, body: JSON.stringify({ results: [{ record: { series_id: 42, title: "Ongoing Saga" } }] }) };
          return { status: 200, body: JSON.stringify({ status: "12 Volumes (Ongoing)" }) };
        }
        return { status: 404, body: "" };
      },
    });
    call("/ether/v1/kinds/comics/browse", { limit: 50 });
    assert.ok(muCalls > 0);
    // The stored catalog expires; the volume count does not.
    for (const k of [...state.kv.keys()]) if (k.includes("comics:cat:")) state.kv.delete(k);
    const calls = muCalls;
    const kids = call("/ether/v1/kinds/comics/browse", { parentId: "al7", limit: 50 }).body.items as any[];
    assert.equal(kids.length, 12);
    assert.equal(muCalls, calls, "a quick build asked MangaUpdates again");
  });

  it("changing MangaUpdates or Metron sign-in invalidates the catalog", () => {
    const keysFor = (settings: Record<string, unknown>) => {
      const state = installMockHost({
        settings: { enable_manga: true, manga_titles: 20, ...settings },
        httpHandler: (req) =>
          req.url.includes("graphql.anilist.co")
            ? {
                status: 200,
                body: JSON.stringify({ data: { Page: { pageInfo: { hasNextPage: false }, media: [manga(1, "One", 2)] } } }),
              }
            : { status: 404, body: "" },
      });
      call("/ether/v1/kinds/comics/browse", { limit: 50 });
      return [...state.kv.keys()].filter((k) => k.endsWith(":idx"));
    };
    assert.notDeepEqual(keysFor({ enable_mangaupdates: true }), keysFor({ enable_mangaupdates: false }));
    const withMetron = { enable_mangaupdates: false, metron_username: "reader" };
    const noPassword = keysFor(withMetron);
    const keysWithPassword = (() => {
      const state = installMockHost({
        settings: { enable_manga: true, manga_titles: 20, ...withMetron },
        secrets: { metron_password: "pässwörd" },
        httpHandler: (req) =>
          req.url.includes("graphql.anilist.co")
            ? {
                status: 200,
                body: JSON.stringify({ data: { Page: { pageInfo: { hasNextPage: false }, media: [manga(1, "One", 2)] } } }),
              }
            : { status: 404, body: "" },
      });
      call("/ether/v1/kinds/comics/browse", { limit: 50 });
      return [...state.kv.keys()].filter((k) => k.endsWith(":idx"));
    })();
    assert.notDeepEqual(keysWithPassword, noPassword);
  });

  it("asks MangaUpdates for a bounded batch of volume counts per call", () => {
    const ongoing = Array.from({ length: 40 }, (_, n) => manga(n + 1, `Ongoing ${n + 1}`, null));
    let searches = 0;
    const state = installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: true, manga_titles: 40 },
      httpHandler: (req) => {
        if (req.url.includes("graphql.anilist.co")) {
          return {
            status: 200,
            body: JSON.stringify({ data: { Page: { pageInfo: { hasNextPage: false }, media: ongoing } } }),
          };
        }
        if (req.url.endsWith("/series/search")) {
          searches++;
          const q = JSON.parse(String(req.body)).search as string;
          return { status: 200, body: JSON.stringify({ results: [{ record: { series_id: searches, title: q } }] }) };
        }
        if (req.url.includes("mangaupdates")) return { status: 200, body: JSON.stringify({ status: "4 Volumes (Ongoing)" }) };
        return { status: 404, body: "" };
      },
    });
    call("/ether/v1/kinds/comics/browse", { limit: 50 });
    const counted = () => [...state.kv.keys()].filter((k) => k.includes("comics:muvol:")).length;
    assert.ok(counted() > 0 && counted() <= 12, `one call looked up ${counted()} series`);
    // The next build continues where the last stopped.
    for (const k of [...state.kv.keys()]) if (k.includes("comics:cat:")) state.kv.delete(k);
    const first = counted();
    call("/ether/v1/kinds/comics/browse", { limit: 50 });
    assert.ok(counted() > first && counted() <= first + 12);
  });

  it("matches the first book of a series without a volume count, never a spin-off", () => {
    const item = {
      id: "al1-v1",
      level: "volume",
      title: "Hitori",
      fields: {},
      hints: { kind: "comics", ctype: "manga", series: "Hitori", aliases: [], volume: 1, volumes: 0 },
    } as any;
    const cases: Array<[string, string]> = [
      ["Hitori (Digital) (Group)", ""],
      ["Hitori v01 (2021) (Digital).cbz", ""],
      ["Hitori 001 (Digital)", ""],
      ["Hitori v02 (Digital)", "volume 2 of a series listed as one book"],
      ["Hitori Side Story v01 (Digital)", "another series or a spin-off"],
      ["Hitori v01-v03 (Digital)", "several volumes"],
    ];
    for (const [name, why] of cases) assert.equal(comicsMatch(item, name), why, name);
  });

  it("tells comic runs apart by year and reads decimal issues", () => {
    const issue = (num: string, year: number) =>
      ({
        id: `mt${num}`,
        level: "volume",
        title: `Batman #${num}`,
        fields: {},
        hints: { kind: "comics", ctype: "comic", series: "Batman", aliases: [], issue: num, year },
      }) as any;
    assert.equal(comicsMatch(issue("1", 2016), "Batman (2016) 001 (2016) (Digital)"), "");
    assert.equal(comicsMatch(issue("1", 2016), "Batman (1940) 001 (1940) (Digital)"), "different series run (1940)");
    assert.equal(comicsMatch(issue("1.5", 2016), "Batman (2016) #1.5 (Digital).cbz"), "");
    assert.equal(comicsMatch(issue("1", 2016), "Batman (2016) #1.5 (Digital).cbz"), "different issue (1.5)");
    const jojo = {
      id: "al9-v1",
      level: "volume",
      title: "JoJo's Bizarre Adventure Vol. 1",
      fields: {},
      hints: { kind: "comics", ctype: "manga", series: "JoJo's Bizarre Adventure", aliases: [], volume: 1, volumes: 5 },
    } as any;
    assert.equal(comicsMatch(jojo, "JoJos Bizarre Adventure v01 (Digital)"), "");
    assert.equal(comicsWords("Pokémon & Friends"), "pokemon and friends");
  });

  it("rejects CBR-only releases and prefers CBZ files", () => {
    const item = {
      id: "al1-v2",
      level: "volume",
      title: "One Vol. 2",
      fields: {},
      hints: { kind: "comics", ctype: "manga", series: "One", aliases: [], volume: 2, volumes: 5 },
    } as any;
    assert.equal(comicsScore(item, { title: "One v02 (Digital).cbr" }).rejected, true);
    assert.equal(comicsScore(item, { title: "One v02 (Digital) cbr cbz" }).rejected, false);
    const files = [
      { path: "One v02.epub", size: 5e6, index: 0 },
      { path: "One v02.cbz", size: 9e7, index: 1 },
    ];
    assert.equal(selectReleaseFiles(item, files as any)?.mime, "application/vnd.comicbook+zip");
    const packed = selectReleaseFiles(item, [{ path: "One.v02.Hybrid.Comic.rar", size: 9e7, index: 0 }] as any);
    assert.equal(packed?.mime, "application/vnd.comicbook+zip");
  });
});

describe("bracketed series titles and broad category fallback", () => {
  const sunriseAudio: KindItem = {
    id: "aud-B0D6P455PH",
    level: "audiobook",
    title: "Sunrise on the Reaping (The Hunger Games)",
    year: 2025,
    playable: true,
    fields: {
      authors: [{ name: "Suzanne Collins", role: "Author" }],
      narrators: [{ name: "Jefferson White", role: "Narrator" }],
    },
    hints: {
      kind: "audiobooks",
      source: "audible",
      sourceId: "aud-B0D6P455PH",
      title: "Sunrise on the Reaping (The Hunger Games)",
      authors: ["Suzanne Collins"],
      narrators: ["Jefferson White"],
      series: "The Hunger Games",
      year: 2025,
      asin: "B0D6P455PH",
      durationSec: 46080,
      unabridged: true,
      language: "English",
      preferredFormat: "m4b",
    },
  } as KindItem;

  const resolveBody = JSON.stringify({ item: sunriseAudio });
  const parse = (resp: { body?: unknown }) =>
    (typeof resp.body === "string" ? JSON.parse(resp.body) : resp.body) as {
      sources: Array<{ pattern: string; release?: { title?: string } }>;
      pending?: boolean;
      job?: string;
    };

  it("drops a trailing bracketed series from the main title and search queries", () => {
    assert.equal(extractTargetMeta(sunriseAudio).mainTitle, "Sunrise on the Reaping");
    assert.deepEqual(buildSearchQueries(sunriseAudio), [
      "Sunrise on the Reaping collins",
      "B0D6P455PH",
      "Sunrise on the Reaping",
    ]);
    const bracketed = { ...sunriseAudio, hints: { ...sunriseAudio.hints, title: "Dune [Book 1]" } } as KindItem;
    assert.equal(extractTargetMeta(bracketed).mainTitle, "Dune");
    const onlyBrackets = { ...sunriseAudio, hints: { ...sunriseAudio.hints, title: "(Untitled)" } } as KindItem;
    assert.equal(extractTargetMeta(onlyBrackets).mainTitle, "(Untitled)");
  });

  it("accepts real indexer release names for the audiobook and rejects the soundtrack and ebook", () => {
    const ok = scoreCandidate(sunriseAudio, {
      title: "Suzanne.Collins-Sunrise.on.the.Reaping.A.Hunger.Games.Novel",
      nzbUrl: "https://nzb.example/1",
      size: 748_000_000,
    });
    assert.equal(ok.rejected, false, ok.reasons.join("; "));
    const ebook = scoreCandidate(sunriseAudio, {
      title: "Suzanne.Collins-[The.Hunger.Games]-Sunrise.on.the.Reaping.azw3.epub.mobi",
      nzbUrl: "https://nzb.example/2",
      size: 4_000_000,
    });
    assert.equal(ebook.rejected, true);
    const ost = scoreCandidate(sunriseAudio, {
      title: "VA-The Hunger Games Sunrise On The Reaping The Album-OST-2CD-FLAC-2026-PERFECT",
      nzbUrl: "https://nzb.example/3",
      size: 698_000_000,
    });
    assert.ok(ost.rejected || ost.score < ok.score, `OST should rank below the audiobook (${ost.score} vs ${ok.score})`);
  });

  it("picks the parent category only when the configured list lacks it", () => {
    assert.equal(broadSearchCategory("audiobooks", "3030"), "3000");
    assert.equal(broadSearchCategory("audiobooks", "3030, 3000"), undefined);
    assert.equal(broadSearchCategory("books", "7000,7020"), undefined);
    assert.equal(broadSearchCategory("books", "7020"), "7000");
  });

  for (const configured of ["empty", "unrelated", "wrong files"]) {
    it(`finds the release under 3000 when 3030 returns ${configured}`, () => {
      const searches: Array<{ query?: string; category?: string }> = [];
      installMockHost({
        sourcesHandler: (q) => {
          const qq = q as SourceQuery & { query?: string; category?: string };
          if (q.kind === "indexer_search") {
            searches.push({ query: qq.query, category: qq.category });
            if (qq.category === "3000" && qq.query === "Sunrise on the Reaping collins") {
              return [
                {
                  nzbUrl: "https://nzb.example/sunrise",
                  title: "Suzanne.Collins-Sunrise.on.the.Reaping.A.Hunger.Games.Novel",
                  size: 748_000_000,
                  indexer: "MockGeek",
                },
              ];
            }
            if (qq.category === "3030" && configured !== "empty") {
              return [{
                nzbUrl: "https://nzb.example/wrong",
                title: configured === "unrelated" ? "An Unrelated Audiobook" : "Suzanne Collins - Sunrise on the Reaping",
                size: 748_000_000,
              }];
            }
            return [];
          }
          if (q.kind === "usenet_check") return [{ nzbUrl: "https://nzb.example/sunrise", alive: true } as SourceCandidate];
          if (q.kind === "release_files") {
            if (q.candidate?.nzbUrl === "https://nzb.example/wrong") {
              return [{ files: [{ index: 0, path: "readme.txt", size: 10 }] }];
            }
            return [
              {
                nzbUrl: "https://nzb.example/sunrise",
                files: [{ index: 0, path: "Sunrise on the Reaping/Sunrise on the Reaping.m4b", size: 740_000_000 }],
              },
            ];
          }
          return [];
        },
      });

      const first = parse(handle({ method: "POST", path: "/ether/v1/kinds/audiobooks/resolve", body: resolveBody }));
      assert.equal(first.pending, true);
      assert.equal(first.job, "/ether/job/prepare");
      assert.ok(searches.every((s) => s.category === "3030"), "resolve stays in the configured category");

      const prep = handle({ method: "POST", path: "/ether/job/prepare", body: resolveBody });
      const prepBody = (typeof prep.body === "string" ? JSON.parse(prep.body) : prep.body) as { prepared: number };
      assert.equal(prepBody.prepared, 1);
      assert.ok(searches.some((s) => s.category === "3000"));

      const second = parse(handle({ method: "POST", path: "/ether/v1/kinds/audiobooks/resolve", body: resolveBody }));
      assert.equal(second.sources.length, 1);
      assert.equal(second.sources[0].pattern, "release");
    });
  }

  it("answers no sources after a prepare that found nothing, instead of looping", () => {
    let searchCount = 0;
    installMockHost({
      sourcesHandler: (q) => {
        if (q.kind === "indexer_search") searchCount++;
        return [];
      },
    });
    const first = parse(handle({ method: "POST", path: "/ether/v1/kinds/audiobooks/resolve", body: resolveBody }));
    assert.equal(first.pending, true);
    handle({ method: "POST", path: "/ether/job/prepare", body: resolveBody });
    const before = searchCount;
    const second = parse(handle({ method: "POST", path: "/ether/v1/kinds/audiobooks/resolve", body: resolveBody }));
    assert.equal(second.pending, undefined);
    assert.equal(second.sources.length, 0);
    assert.equal(searchCount, before, "no new indexer searches while the miss is remembered");
  });
});

describe("exact lookups by ISBN, upstream id and page link", () => {
  const refOf = (q: string) => parseBookQuery(q)?.ref;

  it("recognises ISBN-10 and ISBN-13 with or without hyphens and checks the check digit", () => {
    assert.equal(isValidIsbn("0140328726"), true);
    assert.equal(isValidIsbn("9780140328721"), true);
    assert.equal(isValidIsbn("080442957X"), true);
    assert.equal(isValidIsbn("9780140328722"), false);
    assert.deepEqual(refOf("978-0-14-032872-1"), { type: "isbn", isbn: "9780140328721" });
    assert.deepEqual(refOf("ISBN: 0-14-032872-6"), { type: "isbn", isbn: "0140328726" });
    assert.deepEqual(refOf("isbn 080442957x"), { type: "isbn", isbn: "080442957X" });
    assert.equal(parseBookQuery("9780140328722"), null, "bad check digit stays free text");
    assert.equal(parseBookQuery("1984"), null);
    assert.equal(parseBookQuery("Fantastic Mr Fox"), null);
  });

  it("recognises Open Library work, edition and ISBN links and bare ids", () => {
    assert.deepEqual(refOf("OL45804W"), { type: "ol-work", id: "OL45804W" });
    assert.deepEqual(refOf("ol7353617m"), { type: "ol-edition", id: "OL7353617M" });
    assert.deepEqual(refOf("https://openlibrary.org/works/OL45804W/Fantastic_Mr_Fox"), {
      type: "ol-work",
      id: "OL45804W",
    });
    assert.deepEqual(refOf("openlibrary.org/books/OL7353617M/Fantastic_Mr._Fox"), {
      type: "ol-edition",
      id: "OL7353617M",
    });
    assert.deepEqual(refOf("https://openlibrary.org/isbn/9780140328721"), {
      type: "isbn",
      isbn: "9780140328721",
    });
    assert.deepEqual(refOf("https://openlibrary.org/authors/OL34184A/Roald_Dahl"), { type: "ol-author", id: "OL34184A" });
  });

  it("recognises Audible ASINs and product links on any marketplace", () => {
    assert.deepEqual(refOf("B08G9PRS1K"), { type: "asin", asin: "B08G9PRS1K" });
    assert.deepEqual(refOf("b08g9prs1k"), { type: "asin", asin: "B08G9PRS1K" });
    const us = parseBookQuery("https://www.audible.com/pd/Project-Hail-Mary-Audiobook/B08G9PRS1K?source_code=X");
    assert.deepEqual(us?.ref, { type: "asin", asin: "B08G9PRS1K" });
    assert.equal(us?.fallbackText, "Project Hail Mary");
    assert.equal(us?.isLink, true);
    assert.deepEqual(refOf("https://www.audible.co.uk/pd/B08G9PRS1K"), { type: "asin", asin: "B08G9PRS1K" });
    assert.deepEqual(refOf("https://www.audible.de/pd/Der-Astronaut-Hoerbuch/B08XQ3Y6W1"), {
      type: "asin",
      asin: "B08XQ3Y6W1",
    });
  });

  it("recognises Hardcover, LibriVox, Standard Ebooks and Gutenberg links", () => {
    const hc = parseBookQuery("https://hardcover.app/books/project-hail-mary/editions/30405283");
    assert.deepEqual(hc?.ref, { type: "hardcover-slug", slug: "project-hail-mary" });
    assert.equal(hc?.fallbackText, "project hail mary");
    const lv = parseBookQuery("https://librivox.org/pride-and-prejudice-v-4-by-jane-austen/");
    assert.deepEqual(lv?.ref, { type: "librivox-slug", slug: "pride-and-prejudice-v-4-by-jane-austen" });
    assert.equal(lv?.fallbackText, "pride and prejudice");
    assert.deepEqual(refOf("https://librivox.org/api/feed/audiobooks/?id=253&format=json"), {
      type: "librivox-id",
      id: "253",
    });
    assert.equal(parseBookQuery("https://librivox.org/search/"), null);
    assert.deepEqual(refOf("https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice"), {
      type: "standard-ebooks",
      slug: "jane-austen/pride-and-prejudice",
    });
    assert.deepEqual(
      refOf("https://standardebooks.org/ebooks/leo-tolstoy/war-and-peace/louise-maude_aylmer-maude/text/single-page"),
      { type: "standard-ebooks", slug: "leo-tolstoy/war-and-peace/louise-maude_aylmer-maude" },
    );
    assert.deepEqual(
      refOf("https://standardebooks.org/ebooks/jane-austen/emma/downloads/jane-austen_emma.epub"),
      { type: "standard-ebooks", slug: "jane-austen/emma" },
    );
    assert.deepEqual(refOf("https://www.gutenberg.org/ebooks/1342"), { type: "gutenberg", id: "1342" });
    assert.deepEqual(refOf("gutenberg.org/cache/epub/1342/pg1342-images.html"), { type: "gutenberg", id: "1342" });
    assert.equal(parseBookQuery("https://example.com/books/1"), null);
  });

  it("recognises the plugin's own ids and which kind they belong to", () => {
    assert.deepEqual(refOf("ol-OL45804W"), { type: "item", id: "ol-OL45804W", kind: "books" });
    assert.deepEqual(refOf("hc-12345"), { type: "item", id: "hc-12345", kind: "books" });
    assert.deepEqual(refOf("hca-12345"), { type: "item", id: "hca-12345", kind: "audiobooks" });
    assert.deepEqual(refOf("aud-B08G9PRS1K"), { type: "item", id: "aud-B08G9PRS1K", kind: "audiobooks" });
    assert.deepEqual(refOf("lv-253"), { type: "item", id: "lv-253", kind: "audiobooks" });
    assert.deepEqual(refOf("gutenberg-1342"), { type: "item", id: "gutenberg-1342", kind: "books" });
    assert.deepEqual(refOf("se-jane-austen-pride-and-prejudice"), {
      type: "item",
      id: "se-jane-austen-pride-and-prejudice",
      kind: "books",
    });
  });

  const olDoc = {
    key: "/works/OL45804W",
    title: "Fantastic Mr Fox",
    author_name: ["Roald Dahl"],
    author_key: ["OL34184A"],
    first_publish_year: 1970,
    cover_i: 6498519,
    subject: ["Foxes", "Juvenile fiction"],
    language: ["eng"],
  };

  it("answers an ISBN search with the exact Open Library work and nothing else", () => {
    const urls: string[] = [];
    installMockHost({
      settings: { enable_standard_ebooks: false },
      httpHandler: (req) => {
        urls.push(req.url);
        if (req.url.includes("openlibrary.org/search.json") && req.url.includes("isbn%3A9780140328721")) {
          return { status: 200, body: JSON.stringify({ docs: [olDoc] }) };
        }
        return { status: 404, body: "" };
      },
    });
    const resp = handle({
      method: "POST",
      path: "/ether/v1/kinds/books/search",
      body: JSON.stringify({ query: "978-0-14-032872-1" }),
    });
    assert.equal(resp.status, 200);
    const items = (resp.body as { items: KindItem[] }).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].id, "ol-OL45804W");
    assert.equal(items[0].fields.isbn, "9780140328721");
    assert.equal(urls.length, 1, "no free-text fan-out after an exact hit");

    // The stored snapshot now answers items/{id}.
    const detail = handle({ method: "GET", path: "/ether/v1/kinds/books/items/ol-OL45804W" });
    assert.equal(detail.status, 200);
    assert.equal(urls.length, 1);
  });

  it("answers an Open Library edition link in Books, and nothing in Audiobooks", () => {
    const urls: string[] = [];
    installMockHost({
      settings: { enable_standard_ebooks: false },
      httpHandler: (req) => {
        urls.push(req.url);
        if (req.url.includes("edition_key%3AOL7353617M")) {
          return { status: 200, body: JSON.stringify({ docs: [olDoc] }) };
        }
        return { status: 404, body: "" };
      },
    });
    const link = "https://openlibrary.org/books/OL7353617M/Fantastic_Mr._Fox";
    const books = handle({ method: "POST", path: "/ether/v1/kinds/books/search", body: JSON.stringify({ query: link }) });
    assert.deepEqual((books.body as { items: KindItem[] }).items.map((i) => i.id), ["ol-OL45804W"]);
    const before = urls.length;
    const audio = handle({ method: "POST", path: "/ether/v1/kinds/audiobooks/search", body: JSON.stringify({ query: link }) });
    assert.deepEqual((audio.body as { items: KindItem[] }).items, []);
    assert.equal(urls.length, before, "an Open Library link is not searched in Audiobooks");
  });

  it("answers an Audible link with that ASIN, and searches its title words when the ASIN is unknown", () => {
    const urls: string[] = [];
    installMockHost({
      httpHandler: (req) => {
        urls.push(req.url);
        if (req.url.includes("api.audible.com/1.0/catalog/products/B08G9PRS1K")) {
          return {
            status: 200,
            body: JSON.stringify({
              product: {
                asin: "B08G9PRS1K",
                title: "Project Hail Mary",
                authors: [{ name: "Andy Weir" }],
                narrators: [{ name: "Ray Porter" }],
                runtime_length_min: 970,
                language: "english",
                content_delivery_type: "SinglePartBook",
                format_type: "unabridged",
                release_date: "2021-05-04",
                product_images: { "500": "https://m.media-amazon.com/images/I/x.jpg" },
              },
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });
    const hit = handle({
      method: "POST",
      path: "/ether/v1/kinds/audiobooks/search",
      body: JSON.stringify({ query: "https://www.audible.com/pd/Project-Hail-Mary-Audiobook/B08G9PRS1K" }),
    });
    const items = (hit.body as { items: KindItem[] }).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].id, "aud-B08G9PRS1K");

    urls.length = 0;
    handle({
      method: "POST",
      path: "/ether/v1/kinds/audiobooks/search",
      body: JSON.stringify({ query: "https://www.audible.com/pd/Some-Other-Book-Audiobook/B0AAAAAAA1" }),
    });
    assert.ok(urls.some((u) => u.includes("products/B0AAAAAAA1")));
    assert.ok(
      urls.some((u) => u.includes("keywords=Some%20Other%20Book")),
      "falls back to a text search on the link's title words",
    );
    assert.ok(!urls.some((u) => u.includes("audible.com%2Fpd")), "never searches the raw link");
  });

  it("falls back to free-text search when a bare ISBN is not found", () => {
    const urls: string[] = [];
    installMockHost({
      settings: { enable_standard_ebooks: false },
      httpHandler: (req) => {
        urls.push(req.url);
        return { status: 200, body: JSON.stringify({ docs: [] }) };
      },
    });
    handle({ method: "POST", path: "/ether/v1/kinds/books/search", body: JSON.stringify({ query: "9780140328721" }) });
    assert.ok(urls.some((u) => u.includes("q=isbn%3A9780140328721")));
    assert.ok(urls.some((u) => u.includes("q=9780140328721")), "then the normal text search");
  });

  it("opens never-synced Hardcover and Gutenberg ids live from their providers", () => {
    const bodies: string[] = [];
    installMockHost({
      secrets: { hardcover_token: "test" },
      settings: { enable_gutenberg: true },
      httpHandler: (req) => {
        if (req.url.includes("api.hardcover.app")) {
          bodies.push(req.body || "");
          return {
            status: 200,
            body: JSON.stringify({
              data: {
                books: [
                  {
                    id: 4242,
                    title: "Project Hail Mary",
                    audio_seconds: 58000,
                    contributions: [{ author: { name: "Andy Weir" } }],
                  },
                ],
              },
            }),
          };
        }
        if (req.url.includes("gutendex.com/books/?ids=1342")) {
          return {
            status: 200,
            body: JSON.stringify({
              results: [
                {
                  id: 1342,
                  title: "Pride and Prejudice",
                  authors: [{ name: "Austen, Jane" }],
                  languages: ["en"],
                  formats: { "application/epub+zip": "https://www.gutenberg.org/ebooks/1342.epub3.images" },
                },
              ],
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });
    const hc = handle({ method: "GET", path: "/ether/v1/kinds/books/items/hc-4242" });
    assert.equal(hc.status, 200);
    assert.equal((hc.body as KindItem).id, "hc-4242");
    assert.ok(bodies[0].includes("id: { _eq: 4242 }"));
    const hca = handle({ method: "GET", path: "/ether/v1/kinds/audiobooks/items/hca-4242" });
    assert.equal((hca.body as KindItem).id, "hca-4242");
    const wrongKind = handle({ method: "GET", path: "/ether/v1/kinds/audiobooks/items/hc-4242" });
    assert.equal(wrongKind.status, 404);
    const gut = handle({ method: "GET", path: "/ether/v1/kinds/books/items/gutenberg-1342" });
    assert.equal(gut.status, 200);
    const gutItem = gut.body as KindItem;
    assert.equal(gutItem.title, "Pride and Prejudice");
    assert.deepEqual(gutItem.fields.authors, [{ name: "Jane Austen", role: "Author" }]);
  });

  it("opens a never-synced Open Library work id live", () => {
    installMockHost({
      httpHandler: (req) =>
        req.url.includes("key%3A%22%2Fworks%2FOL45804W%22")
          ? { status: 200, body: JSON.stringify({ docs: [olDoc] }) }
          : { status: 404, body: "" },
    });
    const resp = handle({ method: "GET", path: "/ether/v1/kinds/books/items/ol-OL45804W" });
    assert.equal(resp.status, 200);
    assert.equal((resp.body as KindItem).title, "Fantastic Mr Fox");
  });

  it("builds a Standard Ebooks entry from the book page with the feed's id", () => {
    const html = `<html><head>
      <meta content="https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice/downloads/cover.jpg" property="og:image"/>
      <meta property="schema:abstract" content="A Regency-era novel of manners."/>
      <meta property="schema:inLanguage" content="en-GB"/></head><body>
      <h1 property="schema:name">Pride and Prejudice</h1>
      <a property="schema:author" typeof="schema:Person" href="/ebooks/jane-austen">
        <span property="schema:name">Jane Austen</span></a>
      <a href="/subjects/fiction">Fiction</a>
      <div property="schema:description"><p>The tale of five unmarried sisters.</p></div>
      <a href="/ebooks/jane-austen/pride-and-prejudice/downloads/jane-austen_pride-and-prejudice.kepub.epub">k</a>
      <a href="/ebooks/jane-austen/pride-and-prejudice/downloads/jane-austen_pride-and-prejudice.epub">e</a>
      </body></html>`;
    const entry = parseStandardEbookPage(html, "jane-austen/pride-and-prejudice");
    assert.ok(entry);
    assert.equal(entry.sourceId, stableExternalId("se", "jane-austen/pride-and-prejudice"));
    assert.equal(entry.title, "Pride and Prejudice");
    assert.deepEqual(entry.authors, [{ name: "Jane Austen", role: "Author" }]);
    assert.equal(entry.summary, "The tale of five unmarried sisters.");
    assert.equal(
      entry.directSources?.[0].url,
      "https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice/downloads/jane-austen_pride-and-prejudice.epub",
    );
    assert.equal(entry.coverUrl, "https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice/downloads/cover.jpg");
  });
});

describe("author, narrator, series and catalogue-id lookups", () => {
  const refOf = (q: string) => parseBookQuery(q)?.ref;
  const search = (kind: string, query: string) =>
    (handle({ method: "POST", path: `/ether/v1/kinds/${kind}/search`, body: JSON.stringify({ query }) }).body as {
      items: KindItem[];
    }).items;

  const audibleProduct = (asin: string, title: string, extra: Record<string, unknown> = {}) => ({
    asin,
    title,
    authors: [{ name: "Brandon Sanderson" }],
    narrators: [{ name: "Michael Kramer" }],
    runtime_length_min: 2700,
    language: "english",
    content_delivery_type: "SinglePartBook",
    format_type: "unabridged",
    release_date: "2010-08-31",
    product_images: { "500": `https://m.media-amazon.com/images/I/${asin}.jpg` },
    ...extra,
  });

  it("recognises author, subject and publisher links on Open Library and bare OL…A ids", () => {
    assert.deepEqual(refOf("OL23919A"), { type: "ol-author", id: "OL23919A" });
    assert.deepEqual(refOf("olid: ol23919a"), { type: "ol-author", id: "OL23919A" });
    assert.deepEqual(refOf("https://openlibrary.org/subjects/science_fiction"), {
      type: "ol-subject",
      name: "science fiction",
    });
    assert.deepEqual(refOf("https://openlibrary.org/publishers/Tor_Books"), { type: "ol-publisher", name: "Tor Books" });
  });

  it("recognises Audible author, series and search links", () => {
    const author = parseBookQuery("https://www.audible.com/author/Brandon-Sanderson/B001IGFHW6?ref=x");
    assert.deepEqual(author?.ref, { type: "person", role: "author", name: "Brandon Sanderson" });
    assert.equal(author?.fallbackText, "Brandon Sanderson");
    assert.deepEqual(refOf("https://www.audible.co.uk/series/The-Stormlight-Archive-Audiobooks/B006K1RP8I"), {
      type: "audible-series",
      asin: "B006K1RP8I",
      name: "The Stormlight Archive",
    });
    assert.deepEqual(refOf("https://www.audible.com/search?searchNarrator=Michael+Kramer"), {
      type: "person",
      role: "narrator",
      name: "Michael Kramer",
    });
    assert.deepEqual(refOf("https://www.audible.com/search?searchAuthor=Andy%20Weir"), {
      type: "person",
      role: "author",
      name: "Andy Weir",
    });
    const words = parseBookQuery("https://www.audible.com/search?keywords=hail+mary");
    assert.deepEqual(words?.ref, { type: "text" });
    assert.equal(words?.fallbackText, "hail mary");
  });

  it("recognises Hardcover, LibriVox, Standard Ebooks and Gutenberg author and series links", () => {
    assert.deepEqual(refOf("https://hardcover.app/authors/brandon-sanderson"), {
      type: "hardcover-author",
      slug: "brandon-sanderson",
    });
    assert.deepEqual(refOf("https://hardcover.app/series/the-stormlight-archive"), {
      type: "hardcover-series",
      slug: "the-stormlight-archive",
    });
    assert.deepEqual(refOf("https://librivox.org/author/9"), { type: "librivox-author", id: "9" });
    assert.deepEqual(refOf("https://standardebooks.org/ebooks/mark-twain"), { type: "se-author", slug: "mark-twain" });
    assert.deepEqual(refOf("https://www.gutenberg.org/ebooks/author/53"), { type: "gutenberg-author", id: "53" });
    // A book page is still one book.
    assert.deepEqual(refOf("https://standardebooks.org/ebooks/mark-twain/the-innocents-abroad"), {
      type: "standard-ebooks",
      slug: "mark-twain/the-innocents-abroad",
    });
  });

  it("recognises Goodreads, WorldCat, LCCN and Amazon links and id prefixes", () => {
    const gr = parseBookQuery("https://www.goodreads.com/book/show/3.Harry_Potter_and_the_Sorcerer_s_Stone");
    assert.deepEqual(gr?.ref, { type: "ol-key", field: "id_goodreads", value: "3" });
    assert.equal(gr?.fallbackText, "Harry Potter and the Sorcerer s Stone");
    assert.deepEqual(refOf("https://www.goodreads.com/author/show/1077326.J_K_Rowling"), {
      type: "person",
      role: "author",
      name: "J K Rowling",
    });
    assert.deepEqual(refOf("https://www.goodreads.com/series/45175-harry-potter"), { type: "series", name: "harry potter" });
    assert.deepEqual(refOf("https://www.worldcat.org/oclc/41272049"), { type: "ol-key", field: "oclc", value: "41272049" });
    assert.deepEqual(refOf("https://search.worldcat.org/title/41272049"), {
      type: "ol-key",
      field: "oclc",
      value: "41272049",
    });
    assert.deepEqual(refOf("https://lccn.loc.gov/2001016431"), { type: "ol-key", field: "lccn", value: "2001016431" });
    assert.deepEqual(refOf("https://www.amazon.com/dp/0140328726"), { type: "isbn", isbn: "0140328726" });
    assert.equal(parseBookQuery("https://www.amazon.com/dp/B08G9PRS1K"), null, "Kindle ASINs are not Audible's");
    assert.deepEqual(refOf("oclc: ocm41272049"), { type: "ol-key", field: "oclc", value: "41272049" });
    assert.deepEqual(refOf("LCCN: 2001-16431"), { type: "ol-key", field: "lccn", value: "2001016431" });
    assert.deepEqual(refOf("goodreads:3"), { type: "ol-key", field: "id_goodreads", value: "3" });
    assert.equal(normalizeLccn("n 78-890351"), "n78890351");
    assert.equal(normalizeLccn("hello"), null);
  });

  it("recognises author, narrator and series prefixes", () => {
    assert.deepEqual(refOf("author: Ursula K. Le Guin"), { type: "person", role: "author", name: "Ursula K. Le Guin" });
    assert.deepEqual(refOf("narrated by: Ray Porter"), { type: "person", role: "narrator", name: "Ray Porter" });
    assert.deepEqual(refOf("series: The Expanse"), { type: "series", name: "The Expanse" });
    assert.equal(parseBookQuery("Author of the Night"), null, "plain words stay free text");
  });

  it("answers an Open Library author link with that author's works, most-edited first", () => {
    const urls: string[] = [];
    installMockHost({
      settings: { enable_standard_ebooks: false },
      httpHandler: (req) => {
        urls.push(req.url);
        if (req.url.includes("q=author_key%3AOL23919A")) {
          assert.ok(req.url.includes("sort=editions"));
          return {
            status: 200,
            body: JSON.stringify({
              docs: [
                { key: "/works/OL82563W", title: "Harry Potter and the Philosopher's Stone", author_name: ["J. K. Rowling"], author_key: ["OL23919A"], cover_i: 1, language: ["eng"] },
                { key: "/works/OL82537W", title: "Harry Potter and the Chamber of Secrets", author_name: ["J. K. Rowling"], author_key: ["OL23919A"], cover_i: 2, language: ["eng"] },
              ],
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });
    const items = search("books", "https://openlibrary.org/authors/OL23919A/J._K._Rowling");
    assert.deepEqual(items.map((i) => i.id), ["ol-OL82563W", "ol-OL82537W"]);
    assert.equal(urls.length, 1, "one request, no free-text fan-out");
  });

  it("answers an Open Library author id in Audiobooks through the author's name on Audible", () => {
    const urls: string[] = [];
    installMockHost({
      httpHandler: (req) => {
        urls.push(req.url);
        if (req.url.endsWith("/authors/OL1394865A.json")) {
          return { status: 200, body: JSON.stringify({ name: "Brandon Sanderson" }) };
        }
        if (req.url.includes("api.audible.com") && req.url.includes("author=Brandon%20Sanderson")) {
          return { status: 200, body: JSON.stringify({ products: [audibleProduct("B003ZWFO7E", "The Way of Kings")] }) };
        }
        return { status: 404, body: "" };
      },
    });
    const items = search("audiobooks", "OL1394865A");
    assert.deepEqual(items.map((i) => i.id), ["aud-B003ZWFO7E"]);
  });

  it("answers an Audible series link with its books in series order", () => {
    installMockHost({
      httpHandler: (req) => {
        if (req.url.includes("catalog/products/B006K1RP8I?")) {
          return {
            status: 200,
            body: JSON.stringify({
              product: {
                asin: "B006K1RP8I",
                title: "The Stormlight Archive",
                content_delivery_type: "BookSeries",
                relationships: [
                  { asin: "B00HWF0MHW", relationship_to_product: "child", relationship_type: "series", sequence: "2", sort: "2" },
                  { asin: "B003ZWFO7E", relationship_to_product: "child", relationship_type: "series", sequence: "1", sort: "1" },
                ],
              },
            }),
          };
        }
        if (req.url.includes("asins=B003ZWFO7E%2CB00HWF0MHW")) {
          return {
            status: 200,
            body: JSON.stringify({
              products: [
                audibleProduct("B00HWF0MHW", "Words of Radiance"),
                audibleProduct("B003ZWFO7E", "The Way of Kings"),
              ],
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });
    const link = "https://www.audible.com/series/The-Stormlight-Archive-Audiobooks/B006K1RP8I";
    const items = search("audiobooks", link);
    assert.deepEqual(items.map((i) => i.title), ["The Way of Kings", "Words of Radiance"]);
    assert.equal(items[0].fields.series, "The Stormlight Archive");
    assert.equal(items[1].index, 2);
    // The /pd/ link Audible gives a series names the same list.
    const pd = search("audiobooks", "https://www.audible.com/pd/The-Stormlight-Archive-Audiobook/B006K1RP8I");
    assert.deepEqual(pd.map((i) => i.title), ["The Way of Kings", "Words of Radiance"]);
    assert.deepEqual(search("books", link), [], "an Audible series is not searched in Books");
  });

  it("answers a narrator search in Audiobooks only", () => {
    const urls: string[] = [];
    installMockHost({
      httpHandler: (req) => {
        urls.push(req.url);
        if (req.url.includes("narrator=Michael%20Kramer")) {
          return { status: 200, body: JSON.stringify({ products: [audibleProduct("B003ZWFO7E", "The Way of Kings")] }) };
        }
        return { status: 404, body: "" };
      },
    });
    assert.deepEqual(search("audiobooks", "narrator: Michael Kramer").map((i) => i.id), ["aud-B003ZWFO7E"]);
    const before = urls.length;
    assert.deepEqual(search("books", "narrator: Michael Kramer"), []);
    assert.equal(urls.length, before);
  });

  it("answers a LibriVox author link with that author's recordings only", () => {
    const book = (id: string, title: string, authorId: string) => ({
      id,
      title,
      language: "English",
      totaltimesecs: 36000,
      url_librivox: `https://librivox.org/${title.toLowerCase().replace(/\s+/g, "-")}/`,
      url_iarchive: `https://archive.org/details/lv${id}`,
      authors: [{ id: authorId, first_name: "Mark", last_name: "Twain" }],
      sections: [{ id: "1", title: "Chapter 1", listen_url: `https://archive.org/download/lv${id}/ch01.mp3`, playtime: "600" }],
    });
    const urls: string[] = [];
    installMockHost({
      httpHandler: (req) => {
        urls.push(req.url);
        if (req.url.includes("api/feed/authors?id=9")) {
          return { status: 200, body: JSON.stringify({ authors: [{ id: "9", first_name: "Mark", last_name: "Twain" }] }) };
        }
        if (req.url.includes("api/feed/audiobooks/") && req.url.includes("author=%5ETwain")) {
          assert.ok(req.url.includes("sort_order=desc"));
          return {
            status: 200,
            body: JSON.stringify({ books: [book("59", "Huckleberry Finn", "9"), book("77", "Other Twain", "1234")] }),
          };
        }
        return { status: 404, body: "" };
      },
    });
    const items = search("audiobooks", "https://librivox.org/author/9");
    assert.deepEqual(items.map((i) => i.id), ["lv-59"]);
  });

  it("lists a Standard Ebooks author page and a Gutenberg author page", () => {
    const seHtml = `<ol>
      <li typeof="schema:Book" about="/ebooks/mark-twain/the-innocents-abroad">
        <div><a href="/ebooks/mark-twain/the-innocents-abroad"><picture>
        <img src="/images/covers/mark-twain_the-innocents-abroad/abc/cover@2x.jpg" alt="" property="schema:image"/></picture></a></div>
        <p><a href="/ebooks/mark-twain/the-innocents-abroad" property="schema:url"><span property="schema:name">The Innocents Abroad</span></a></p>
        <p class="author" typeof="schema:Person" property="schema:author" resource="/ebooks/mark-twain"><a href="https://standardebooks.org/ebooks/mark-twain" property="schema:url"><span property="schema:name">Mark Twain</span></a></p>
      </li>
      <li typeof="schema:Book" about="/ebooks/mark-twain/puddnhead-wilson">
        <p><a href="/ebooks/mark-twain/puddnhead-wilson" property="schema:url"><span property="schema:name">Pudd&#8217;nhead Wilson</span></a></p>
      </li></ol>`;
    const se = parseStandardEbooksAuthorPage(seHtml, "mark-twain");
    assert.deepEqual(se.map((e) => e.sourceId), [
      stableExternalId("se", "mark-twain/the-innocents-abroad"),
      stableExternalId("se", "mark-twain/puddnhead-wilson"),
    ]);
    assert.equal(se[0].authors[0].name, "Mark Twain");
    assert.equal(se[0].coverUrl, "https://standardebooks.org/images/covers/mark-twain_the-innocents-abroad/abc/cover@2x.jpg");
    assert.equal(
      se[0].directSources?.[0].url,
      "https://standardebooks.org/ebooks/mark-twain/the-innocents-abroad/downloads/mark-twain_the-innocents-abroad.epub",
    );
    assert.equal(se[1].title, "Pudd\u2019nhead Wilson");

    const gutHtml = `<li class="booklink"><a class="link" href="/ebooks/76">x</a></li>
      <li class="booklink"><a class="link" href="/ebooks/74">y</a></li>`;
    assert.deepEqual(parseGutenbergAuthorPage(gutHtml), ["76", "74"]);

    installMockHost({
      settings: { enable_gutenberg: true },
      httpHandler: (req) => {
        if (req.url === "https://www.gutenberg.org/ebooks/author/53") return { status: 200, body: gutHtml };
        if (req.url.includes("gutendex.com/books/?ids=76,74")) {
          return {
            status: 200,
            body: JSON.stringify({
              results: [
                { id: 74, title: "The Adventures of Tom Sawyer", authors: [{ name: "Twain, Mark" }], languages: ["en"], formats: {} },
                { id: 76, title: "Adventures of Huckleberry Finn", authors: [{ name: "Twain, Mark" }], languages: ["en"], formats: {} },
              ],
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });
    assert.deepEqual(
      search("books", "https://www.gutenberg.org/ebooks/author/53").map((i) => i.id),
      ["gutenberg-76", "gutenberg-74"],
      "keeps Gutenberg's most-downloaded order",
    );
  });

  it("answers an OCLC number or Goodreads link with the Open Library work", () => {
    installMockHost({
      settings: { enable_standard_ebooks: false },
      httpHandler: (req) =>
        req.url.includes("q=oclc%3A41272049") || req.url.includes("q=id_goodreads%3A3")
          ? {
              status: 200,
              body: JSON.stringify({
                docs: [{ key: "/works/OL82563W", title: "Harry Potter and the Philosopher's Stone", author_name: ["J. K. Rowling"], cover_i: 1, language: ["eng"] }],
              }),
            }
          : { status: 404, body: "" },
    });
    assert.deepEqual(search("books", "https://www.worldcat.org/oclc/41272049").map((i) => i.id), ["ol-OL82563W"]);
    assert.deepEqual(search("books", "https://www.goodreads.com/book/show/3.Harry_Potter").map((i) => i.id), ["ol-OL82563W"]);
  });

  it("answers a Hardcover series link with its books in order when a token is set", () => {
    const bodies: string[] = [];
    installMockHost({
      secrets: { hardcover_token: "test" },
      httpHandler: (req) => {
        if (req.url.includes("api.hardcover.app")) {
          bodies.push(req.body || "");
          return {
            status: 200,
            body: JSON.stringify({
              data: {
                series: [
                  {
                    name: "The Expanse",
                    book_series: [
                      { position: 1, book: { id: 1, title: "Leviathan Wakes", contributions: [{ author: { name: "James S. A. Corey" } }] } },
                      { position: 2, book: { id: 2, title: "Caliban's War", contributions: [{ author: { name: "James S. A. Corey" } }] } },
                    ],
                  },
                ],
              },
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });
    const items = search("books", "https://hardcover.app/series/the-expanse");
    assert.deepEqual(items.map((i) => i.id), ["hc-1", "hc-2"]);
    assert.equal(items[1].fields.series, "The Expanse");
    const sent = JSON.parse(bodies[0]) as { variables: Record<string, unknown> };
    assert.equal(sent.variables.slug, "the-expanse", "the slug travels as a variable");
  });
});

describe("Comics & Manga on the status page", () => {
  const body = (resp: { body?: unknown }) =>
    (typeof resp.body === "string" ? JSON.parse(resp.body) : resp.body) as any;

  it("tests AniList, MangaUpdates and the Metron sign-in", () => {
    const auth: string[] = [];
    installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: true, metron_username: "reader" },
      secrets: { metron_password: "pässwörd" },
      httpHandler: (req) => {
        if (req.url.includes("metron.cloud")) {
          auth.push(String(req.headers?.Authorization || ""));
          return { status: 401, body: "{}" };
        }
        if (req.url.includes("graphql.anilist.co") || req.url.includes("mangaupdates")) {
          return { status: 200, body: "{}" };
        }
        return { status: 404, body: "" };
      },
    });
    const result = body(handle({ method: "POST", path: "/ether/action/testConnections", body: "{}" }));
    const bySource = Object.fromEntries(
      (result.checks as Array<{ source: string; ok: boolean; note: string }>).map((c) => [c.source, c]),
    );
    assert.equal(bySource.AniList.ok, true);
    assert.equal(bySource.MangaUpdates.ok, true);
    assert.equal(bySource.Metron.ok, false);
    assert.equal(bySource.Metron.note, "Sign-in rejected (HTTP 401)");
    assert.deepEqual(auth, ["Basic " + base64Utf8("reader:pässwörd")]);
  });

  it("lists the comics sources with synced counts from the stored catalog", () => {
    installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: false, manga_titles: 20 },
      httpHandler: (req) =>
        req.url.includes("graphql.anilist.co")
          ? {
              status: 200,
              body: JSON.stringify({
                data: {
                  Page: {
                    pageInfo: { hasNextPage: false },
                    media: [
                      { id: 1, title: { romaji: "One" }, volumes: 2, status: "FINISHED" },
                      { id: 2, title: { romaji: "Two" }, volumes: 3, status: "FINISHED" },
                    ],
                  },
                },
              }),
            }
          : { status: 404, body: "" },
    });
    handle({ method: "POST", path: "/ether/v1/kinds/comics/browse", body: JSON.stringify({ limit: 50 }) });
    const view = body(handle({ method: "GET", path: "/ether/view/status" }));
    const lines = (view.data.sources as Array<{ id: string; summaryLine: string }>).map((s) => s.summaryLine);
    assert.ok(lines.includes("AniList (Comics & Manga) - Enabled: 2 manga series synced"), lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith("Metron (Comics & Manga) - Optional")));
  });
});

describe("Comics & Manga live search", () => {
  const media = (id: number, romaji: string, volumes: number | null) => ({
    id,
    title: { romaji },
    volumes,
    status: volumes ? "FINISHED" : "RELEASING",
  });
  const search = (query: string) =>
    (handle({ method: "POST", path: "/ether/v1/kinds/comics/search", body: JSON.stringify({ query }) }).body as {
      items: KindItem[];
    }).items;

  it("recognises AniList and MyAnimeList ids and links", () => {
    assert.deepEqual(parseComicsQuery("https://anilist.co/manga/30002/Berserk/"), { field: "id", id: 30002, text: "" });
    assert.deepEqual(parseComicsQuery("anilist:30002"), { field: "id", id: 30002, text: "" });
    assert.deepEqual(parseComicsQuery("al30002-v3"), { field: "id", id: 30002, text: "" });
    assert.deepEqual(parseComicsQuery("https://myanimelist.net/manga/2/Berserk"), { field: "idMal", id: 2, text: "" });
    assert.deepEqual(parseComicsQuery("mal:2"), { field: "idMal", id: 2, text: "" });
    assert.deepEqual(parseComicsQuery("https://www.mangaupdates.com/series/njeqwry/berserk"), { text: "berserk" });
    assert.deepEqual(parseComicsQuery("https://anilist.co/anime/1/x"), { text: "" });
    assert.deepEqual(parseComicsQuery("20th Century Boys"), { text: "20th Century Boys" });
  });

  it("answers an id with that series and its volumes, and opens it afterwards", () => {
    const sent: any[] = [];
    installMockHost({
      settings: { enable_manga: true, enable_mangaupdates: false },
      httpHandler: (req) => {
        const body = JSON.parse(req.body || "{}");
        sent.push(body);
        const hit = body.variables?.id === 30002;
        return { status: 200, body: JSON.stringify({ data: { Page: { media: hit ? [media(30002, "Berserk", 3)] : [] } } }) };
      },
    });
    assert.deepEqual(search("anilist:30002").map((i) => i.id), ["al30002", "al30002-v1", "al30002-v2", "al30002-v3"]);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].query.includes("isAdult:false"));
    const detail = handle({ method: "GET", path: "/ether/v1/kinds/comics/items/al30002-v2" });
    assert.equal(detail.status, 200);
    assert.equal((detail.body as KindItem).parentId, "al30002");
    assert.deepEqual(search("anilist:5"), []);
  });

  it("lists every series before the volumes, and nothing when manga is off", () => {
    const httpHandler = () => ({
      status: 200,
      body: JSON.stringify({ data: { Page: { media: [media(1, "One", 2), media(2, "Two", null)] } } }),
    });
    installMockHost({ settings: { enable_manga: true, enable_mangaupdates: false }, httpHandler });
    assert.deepEqual(search("some name").map((i) => i.id), ["al1", "al2", "al1-v1", "al1-v2", "al2-v1"]);
    installMockHost({ settings: { enable_manga: false }, httpHandler });
    assert.deepEqual(search("some name"), []);
  });
});
