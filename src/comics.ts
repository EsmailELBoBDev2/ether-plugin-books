// Comics and manga for ether.books: a third library, "Comics & Manga".
//
// One card per series at the top level; its volumes (manga) or issues
// (comics) sit inside it, like an album's tracks, each read like a book
// (CBZ, PDF, EPUB) and found through the owner's indexers in the comics
// category (7030 by default).
//
//   Manga, manhwa and manhua: AniList lists the titles (free, no key);
//   MangaUpdates fills in volume counts AniList leaves empty for ongoing series.
//   Western comics: Metron (free account), the owner's followed series and
//   the newest issues.

import { cacheGet, cachePut, fetchJson, fetchText, nowSec } from "./cache.ts";
import {
  base64Utf8,
  clampSummary,
  fnv1aHex,
  foldDiacritics,
  parseIsoDateToUnix,
  safeHttpsUrl,
  stripHtml,
} from "./text.ts";
import type { ComicsItem, ComicsType, PluginSettings } from "./types.ts";

const COMICS_ANILIST = "https://graphql.anilist.co";
const COMICS_MU = "https://api.mangaupdates.com/v1";
const COMICS_METRON = "https://metron.cloud/api";
// MangaUpdates answers a search in a few seconds. One call does a bounded
// batch of lookups so it never holds a runtime slot for minutes; the catalog
// stays "pending" (short TTL) and the next build continues from the stored counts.
const COMICS_MU_LOOKUPS_PER_CALL = 12;
const COMICS_MU_DEADLINE_MS = 45e3;
const COMICS_METRON_CALLS_PER_CALL = 40;
// The catalog is stored in chunks: one KV value holds at most 256 KiB, and a
// thousand manga with their summaries is several times that.
const COMICS_CHUNK_BYTES = 160 * 1024;
// The library refreshes every 6h; a complete catalog outlives that so an idle
// library is not rebuilt between refreshes. One still waiting on MangaUpdates
// volume counts is kept briefly so the next sync completes it.
const COMICS_CATALOG_TTL = 8 * 3600;
const COMICS_CATALOG_PENDING_TTL = 30 * 60;

export interface MangaSeries {
  k: "manga";
  id: number;
  t: string;
  aliases: string[];
  cover: string;
  genres: string[];
  authors: string[];
  type: ComicsType;
  vols: number;
  done: boolean;
  year: number;
  rating: number;
  sum: string;
  adult: boolean;
}

export interface ComicIssue {
  id: number;
  num: string;
  name: string;
  date: string;
  img: string;
  series: string;
  vol: number;
  began: number;
  sid: number;
}

interface ComicsCatalog {
  manga: MangaSeries[];
  comics: ComicIssue[];
  at: number;
}

// The stored catalog's index: chunk counts, and the chunk holding each
// series card ("al123", "mts45") and each comic issue ("mt678").
interface CatalogIndex {
  at: number;
  m: number;
  c: number;
  p: Record<string, string>;
}

// ---- raw API rows (only the fields read here) ----

interface AniListMedia {
  id?: number;
  title?: { romaji?: string | null; english?: string | null };
  synonyms?: unknown[];
  countryOfOrigin?: string;
  status?: string;
  volumes?: number | null;
  startDate?: { year?: number | null };
  genres?: unknown[];
  coverImage?: { extraLarge?: string; large?: string };
  description?: string | null;
  averageScore?: number | null;
  isAdult?: boolean;
  staff?: { edges?: Array<{ role?: string; node?: { name?: { full?: string } } }> };
}

interface AniListPageDoc {
  data?: { Page?: { pageInfo?: { hasNextPage?: boolean }; media?: AniListMedia[] } };
}

interface MuSearchDoc {
  results?: Array<{ record?: { series_id?: number; title?: string } }>;
}

interface MuSeriesDoc {
  status?: string;
}

interface MetronSeriesRow {
  id?: number;
  series?: string;
  display_name?: string;
  name?: string;
  year_began?: number;
}

interface MetronIssueRow {
  id?: number;
  number?: string;
  name?: string[];
  store_date?: string;
  cover_date?: string;
  image?: string;
  series?: { id?: number; name?: string; volume?: number; year_began?: number };
}

interface MetronPage<T> {
  results?: T[];
  next?: string | null;
}

interface MetronSeriesRef {
  id?: number;
  name?: string;
  began?: number;
  none?: boolean;
}

export function comicsEnabled(settings: PluginSettings): boolean {
  return Boolean(
    settings.enableManga ||
    (settings.metronUser &&
      settings.metronPassword &&
      (settings.comicSeries.length > 0 || settings.comicNewWeeks > 0)),
  );
}

// comicsWords folds a title for comparison like normalizeText does (accents
// dropped, apostrophes removed so "JoJo's" stays "jojos"), and keeps a decimal
// issue number in one token ("1.5" becomes "1p5").
export function comicsWords(s: unknown): string {
  return foldDiacritics(String(s || ""))
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/&/g, " and ")
    .replace(/(\d)\.(\d{1,2})(?!\d)/g, "$1p$2")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function comicsSig(settings: PluginSettings): string {
  return fnv1aHex(
    [
      settings.enableManga,
      settings.mangaTitles,
      settings.mangaOrder,
      settings.includeAdultManga,
      settings.enableMangaUpdates,
      settings.volumesPerSeries,
      settings.comicSeries.join("|"),
      settings.comicNewWeeks,
      Boolean(settings.metronUser),
      Boolean(settings.metronPassword),
    ].join("~"),
  );
}

function comicsAniList(
  query: string,
  variables: Record<string, unknown>,
  settings: PluginSettings,
  cacheKey: string,
  ttl: number,
): AniListPageDoc | null {
  return fetchJson<AniListPageDoc>(COMICS_ANILIST, {
    provider: "anilist",
    settings,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
    cacheKey,
    cacheTtlSec: ttl,
  });
}

const COMICS_MANGA_FIELDS =
  "id title{romaji english} synonyms countryOfOrigin status volumes chapters startDate{year} genres coverImage{extraLarge large} description(asHtml:false) averageScore isAdult staff(perPage:4,sort:RELEVANCE){edges{role node{name{full}}}}";

function comicsTypeOf(country: unknown): ComicsType {
  return country === "KR" ? "Manhwa" : country === "CN" || country === "TW" ? "Manhua" : "Manga";
}

function comicsMangaSeries(m: AniListMedia): MangaSeries | null {
  const title = String(m?.title?.romaji || m?.title?.english || "").trim();
  if (!m?.id || !title) return null;
  const english = String(m?.title?.english || "").trim();
  const aliases: string[] = [];
  for (const a of [english, ...(Array.isArray(m.synonyms) ? m.synonyms : [])]) {
    const s = String(a || "").trim();
    if (
      s &&
      /[a-z]{3}/i.test(s) &&
      s.toLowerCase() !== title.toLowerCase() &&
      !aliases.some((x) => x.toLowerCase() === s.toLowerCase()) &&
      aliases.length < 6
    )
      aliases.push(s);
  }
  const authors: string[] = [];
  for (const e of Array.isArray(m?.staff?.edges) ? m.staff.edges : []) {
    const role = String(e?.role || "");
    const name = String(e?.node?.name?.full || "").trim();
    if (
      name &&
      /story|art|original/i.test(role) &&
      !/assist/i.test(role) &&
      !authors.includes(name)
    )
      authors.push(name);
  }
  return {
    k: "manga",
    id: Number(m.id),
    // English readers search official English releases by their English title.
    t: english || title,
    aliases:
      english && english !== title
        ? [title, ...aliases.filter((a) => a !== english)].slice(0, 6)
        : aliases,
    cover: safeHttpsUrl(m?.coverImage?.extraLarge || m?.coverImage?.large) || "",
    genres: (Array.isArray(m.genres) ? m.genres : []).slice(0, 8).map(String),
    authors: authors.slice(0, 4),
    type: comicsTypeOf(m.countryOfOrigin),
    vols: Number(m.volumes) || 0,
    done: m.status === "FINISHED",
    year: Number(m?.startDate?.year) || 0,
    rating: Number(m.averageScore) || 0,
    sum: clampSummary(stripHtml(m.description || ""), 900) || "",
    adult: Boolean(m.isAdult),
  };
}

// comicsMangaList reads the configured number of AniList titles, 50 a page
// (each page cached for 12h).
function comicsMangaList(settings: PluginSettings): MangaSeries[] {
  const sort =
    settings.mangaOrder === "trending"
      ? "TRENDING_DESC"
      : settings.mangaOrder === "newest"
        ? "START_DATE_DESC"
        : "POPULARITY_DESC";
  const adultArg = settings.includeAdultManga ? "" : ",isAdult:false";
  const out: MangaSeries[] = [];
  const pages = Math.max(1, Math.ceil(settings.mangaTitles / 50));
  for (let page = 1; page <= pages; page++) {
    const doc = comicsAniList(
      `query($page:Int,$sort:[MediaSort]){Page(page:$page,perPage:50){pageInfo{hasNextPage} media(type:MANGA${adultArg},sort:$sort,format_in:[MANGA,ONE_SHOT]){${COMICS_MANGA_FIELDS}}}}`,
      { page, sort: [sort] },
      settings,
      `comics:al:${sort}:${settings.includeAdultManga ? 1 : 0}:${page}`,
      12 * 3600,
    );
    const media = Array.isArray(doc?.data?.Page?.media) ? doc.data.Page.media : [];
    for (const m of media) {
      const s = comicsMangaSeries(m);
      if (s && out.length < settings.mangaTitles) out.push(s);
    }
    if (!doc?.data?.Page?.pageInfo?.hasNextPage || media.length === 0) break;
  }
  return out;
}

// comicsCachedMuVolumes is a stored MangaUpdates volume count, or null.
function comicsCachedMuVolumes(id: number): number | null {
  const hit = cacheGet<number>(`comics:muvol:${id}`);
  return hit === null ? null : Number(hit) || 0;
}

// comicsMuVolumes asks MangaUpdates how many volumes a series has ("30 Volumes (Complete)").
function comicsMuVolumes(series: MangaSeries, settings: PluginSettings): number {
  const cached = comicsCachedMuVolumes(series.id);
  if (cached !== null) return cached;
  let vols = 0;
  for (const q of [series.t, ...series.aliases].slice(0, 2)) {
    const found = fetchJson<MuSearchDoc>(`${COMICS_MU}/series/search`, {
      provider: "mangaupdates",
      settings,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ search: q, perpage: 5 }),
    });
    const results = Array.isArray(found?.results) ? found.results : [];
    const want = comicsWords(q);
    const hitRec = results
      .map((r) => r?.record)
      .find((r) => r && comicsWords(r.title) === want);
    if (!hitRec?.series_id) continue;
    const detail = fetchJson<MuSeriesDoc>(`${COMICS_MU}/series/${hitRec.series_id}`, {
      provider: "mangaupdates",
      settings,
    });
    const m = /(\d+)\s+volumes?/i.exec(String(detail?.status || ""));
    if (m) vols = Number(m[1]) || 0;
    break;
  }
  cachePut(`comics:muvol:${series.id}`, vols, vols > 0 ? 7 * 86400 : 86400);
  return vols;
}

function comicsMetron<T>(path: string, settings: PluginSettings): MetronPage<T> | null {
  if (!settings.metronUser || !settings.metronPassword) return null;
  const auth = "Basic " + base64Utf8(`${settings.metronUser}:${settings.metronPassword}`);
  return fetchJson<MetronPage<T>>(`${COMICS_METRON}${path}`, {
    provider: "metron",
    settings,
    headers: { Authorization: auth, Accept: "application/json" },
  });
}

// comicsMetronAuthHeader is exported for tests.
export function comicsMetronAuthHeader(user: string, password: string): string {
  return "Basic " + base64Utf8(`${user}:${password}`);
}

function comicsIssueRow(r: MetronIssueRow): ComicIssue | null {
  if (!r?.id) return null;
  return {
    id: Number(r.id),
    num: String(r.number || "").trim(),
    name: Array.isArray(r.name) ? String(r.name[0] || "") : "",
    date: String(r.store_date || r.cover_date || ""),
    img: safeHttpsUrl(r.image) || "",
    series: String(r?.series?.name || "").trim(),
    vol: Number(r?.series?.volume) || 0,
    began: Number(r?.series?.year_began) || 0,
    sid: Number(r?.series?.id) || 0,
  };
}

// comicsMetronList reads the followed series' newest issues and the newest
// issues overall. Each series lookup and issue list is cached, so a budget
// of requests per call fills the list over a few syncs without waiting.
// cacheOnly reads what earlier syncs stored and makes no request.
function comicsMetronList(settings: PluginSettings, cacheOnly: boolean): ComicIssue[] {
  if (!settings.metronUser || !settings.metronPassword) return [];
  let calls = 0;
  const budget = cacheOnly ? 0 : COMICS_METRON_CALLS_PER_CALL;
  const out: ComicIssue[] = [];
  for (const want of settings.comicSeries) {
    const m = /^(.*?)\s*\((\d{4})\)\s*$/.exec(want);
    const name = (m ? m[1] : want).trim();
    const year = m ? Number(m[2]) : 0;
    const sKey = `comics:mtseries:${comicsWords(want)}`;
    let series = cacheGet<MetronSeriesRef>(sKey);
    if (series === null) {
      if (calls >= budget) continue;
      calls++;
      const doc = comicsMetron<MetronSeriesRow>(`/series/?name=${encodeURIComponent(name)}`, settings);
      const rows: MetronSeriesRow[] = Array.isArray(doc?.results) ? doc.results : [];
      const exact = rows.filter(
        (r) =>
          comicsWords(
            String(r?.series || r?.display_name || r?.name || "").replace(/\(\d{4}\)/, ""),
          ) === comicsWords(name),
      );
      const pool = exact.length ? exact : rows;
      const pick = year
        ? pool.find((r) => Number(r?.year_began) === year) || pool[0]
        : pool.sort((a, b) => (Number(b?.year_began) || 0) - (Number(a?.year_began) || 0))[0];
      series = pick?.id
        ? {
            id: Number(pick.id),
            name: String(pick.series || pick.display_name || pick.name || name).replace(
              /\s*\(\d{4}\)\s*$/,
              "",
            ),
            began: Number(pick.year_began) || 0,
          }
        : { none: true };
      cachePut(sKey, series, 7 * 86400);
    }
    if (!series || series.none || !series.id) continue;
    const iKey = `comics:mtissues:${series.id}`;
    let issues = cacheGet<ComicIssue[]>(iKey);
    if (issues === null) {
      if (calls >= budget) continue;
      calls++;
      // A long series spans several pages; follow them within the request budget.
      issues = [];
      let path = `/issue/?series_id=${series.id}`;
      for (let pg = 0; path && pg < 6 && calls <= budget; pg++) {
        if (pg > 0) calls++;
        const doc = comicsMetron<MetronIssueRow>(path, settings);
        for (const row of Array.isArray(doc?.results) ? doc.results : []) {
          const issue = comicsIssueRow(row);
          if (issue) issues.push(issue);
        }
        const next = typeof doc?.next === "string" ? doc.next : "";
        path = next.startsWith(COMICS_METRON) ? next.slice(COMICS_METRON.length) : "";
      }
      cachePut(iKey, issues, 12 * 3600);
    }
    const newest = issues
      .slice()
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
      .slice(0, settings.volumesPerSeries);
    for (const i of newest)
      out.push({
        ...i,
        series: i.series || series.name || "",
        began: i.began || series.began || 0,
      });
  }
  if (settings.comicNewWeeks > 0) {
    const after = new Date(Date.now() - settings.comicNewWeeks * 7 * 86400 * 1e3)
      .toISOString()
      .slice(0, 10);
    const nKey = `comics:mtnew:${after}`;
    let fresh = cacheGet<ComicIssue[]>(nKey);
    if (fresh === null && calls < budget) {
      calls++;
      const doc = comicsMetron<MetronIssueRow>(`/issue/?store_date_range_after=${after}`, settings);
      fresh = [];
      for (const row of Array.isArray(doc?.results) ? doc.results : []) {
        const issue = comicsIssueRow(row);
        if (issue) fresh.push(issue);
      }
      cachePut(nKey, fresh, 6 * 3600);
    }
    for (const i of fresh || []) if (!out.some((x) => x.id === i.id)) out.push(i);
  }
  return out;
}

// ---- the stored catalog: an index plus chunks, each well under 256 KiB ----

function catalogKey(settings: PluginSettings): string {
  return `comics:cat:${comicsSig(settings)}`;
}

// chunked splits rows into groups whose JSON stays under COMICS_CHUNK_BYTES,
// never splitting a group (one comic series' issues stay together).
function chunked<T>(groups: T[][]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let size = 2;
  for (const g of groups) {
    const gSize = JSON.stringify(g).length;
    if (cur.length > 0 && size + gSize > COMICS_CHUNK_BYTES) {
      out.push(cur);
      cur = [];
      size = 2;
    }
    cur.push(...g);
    size += gSize;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function storeCatalog(settings: PluginSettings, cat: ComicsCatalog, ttl: number): void {
  const key = catalogKey(settings);
  const idx: CatalogIndex = { at: cat.at, m: 0, c: 0, p: {} };
  const mChunks = chunked(cat.manga.map((s) => [s]));
  mChunks.forEach((chunk, n) => {
    for (const s of chunk) idx.p[`al${s.id}`] = `m${n}`;
    cachePut(`${key}:m${n}`, chunk, ttl);
  });
  idx.m = mChunks.length;
  const bySeries = new Map<string, ComicIssue[]>();
  for (const i of cat.comics) {
    const sid = comicsIssueSeriesId(i);
    const g = bySeries.get(sid) || [];
    g.push(i);
    bySeries.set(sid, g);
  }
  const cChunks = chunked([...bySeries.values()]);
  cChunks.forEach((chunk, n) => {
    for (const i of chunk) {
      idx.p[comicsIssueSeriesId(i)] = `c${n}`;
      idx.p[`mt${i.id}`] = `c${n}`;
    }
    cachePut(`${key}:c${n}`, chunk, ttl);
  });
  idx.c = cChunks.length;
  // The index goes last: a reader that finds it finds its chunks.
  cachePut(`${key}:idx`, idx, ttl);
}

function loadIndex(settings: PluginSettings): CatalogIndex | null {
  const idx = cacheGet<CatalogIndex>(`${catalogKey(settings)}:idx`);
  return idx && typeof idx.m === "number" && idx.p ? idx : null;
}

function loadChunk<T>(settings: PluginSettings, tag: string): T[] | null {
  const rows = cacheGet<T[]>(`${catalogKey(settings)}:${tag}`);
  return Array.isArray(rows) ? rows : null;
}

function loadCatalog(settings: PluginSettings): ComicsCatalog | null {
  const idx = loadIndex(settings);
  if (!idx) return null;
  const manga: MangaSeries[] = [];
  const comics: ComicIssue[] = [];
  for (let n = 0; n < idx.m; n++) {
    const rows = loadChunk<MangaSeries>(settings, `m${n}`);
    if (!rows) return null;
    manga.push(...rows);
  }
  for (let n = 0; n < idx.c; n++) {
    const rows = loadChunk<ComicIssue>(settings, `c${n}`);
    if (!rows) return null;
    comics.push(...rows);
  }
  return { manga, comics, at: idx.at };
}

// comicsCatalog is the list behind the library, rebuilt at most every few hours.
// quick (a browse of one series or an item detail, which have short deadlines)
// never waits on MangaUpdates or Metron: it uses the volume counts and issue
// lists earlier syncs stored, and does not store what it built.
function comicsCatalog(settings: PluginSettings, quick: boolean): ComicsCatalog {
  const stored = loadCatalog(settings);
  if (stored) return stored;
  const started = Date.now();
  const manga = settings.enableManga ? comicsMangaList(settings) : [];
  let lookups = 0;
  let missing = 0;
  for (const s of manga) {
    if (s.vols > 0) continue;
    if (settings.enableMangaUpdates) {
      const cached = comicsCachedMuVolumes(s.id);
      if (cached !== null) {
        s.vols = cached;
      } else if (
        !quick &&
        lookups < COMICS_MU_LOOKUPS_PER_CALL &&
        Date.now() - started < COMICS_MU_DEADLINE_MS
      ) {
        lookups++;
        s.vols = comicsMuVolumes(s, settings);
      }
    }
    if (!s.vols) missing++;
  }
  const comics = comicsMetronList(settings, quick);
  const catalog: ComicsCatalog = { manga, comics, at: nowSec() };
  if (!quick) {
    storeCatalog(
      settings,
      catalog,
      missing > 0 && settings.enableMangaUpdates ? COMICS_CATALOG_PENDING_TTL : COMICS_CATALOG_TTL,
    );
  }
  return catalog;
}

// ---- items ----

export function comicsMangaItems(s: MangaSeries, settings: PluginSettings): ComicsItem[] {
  const total = Math.max(1, s.vols || 1);
  const count = Math.min(total, settings.volumesPerSeries);
  const items: ComicsItem[] = [];
  for (let n = 1; n <= count; n++) {
    const title = s.vols ? `${s.t} Vol. ${n}` : s.t;
    const fields: Record<string, unknown> = {
      series: s.t,
      series_number: String(n),
      authors: s.authors.map((name) => ({ name })),
      type: s.type,
      source: s.vols && !s.done ? "MangaUpdates" : "AniList",
      format: "CBZ",
      language: "English",
    };
    if (s.genres.length) fields.genres = s.genres;
    const item: ComicsItem = {
      id: `al${s.id}-v${n}`,
      level: "volume",
      parentId: `al${s.id}`,
      playable: true,
      title,
      index: n,
      etag: fnv1aHex(`${s.id}|${n}|${s.vols}|${s.t}|${s.cover}`),
      fields,
      hints: {
        kind: "comics",
        ctype: "manga",
        title,
        series: s.t,
        aliases: s.aliases,
        volume: n,
        volumes: s.vols,
        year: s.year,
        authors: s.authors,
      },
    };
    if (s.year) item.year = s.year;
    if (s.sum) item.summary = s.sum;
    if (s.rating) item.rating = Math.round(s.rating) / 10;
    if (s.cover)
      item.art = [
        { role: "poster", url: s.cover },
        { role: "thumb", url: s.cover },
      ];
    items.push(item);
  }
  return items;
}

function comicsIssueItem(i: ComicIssue): ComicsItem | null {
  if (!i.series || !i.num) return null;
  const seriesLabel = i.began ? `${i.series} (${i.began})` : i.series;
  const title = `${i.series} #${i.num}`;
  const fields: Record<string, unknown> = {
    series: seriesLabel,
    series_number: i.num,
    type: "Comic",
    source: "Metron",
    format: "CBZ",
    language: "English",
  };
  if (i.date) fields.release_date = i.date;
  const item: ComicsItem = {
    id: `mt${i.id}`,
    level: "volume",
    parentId: comicsIssueSeriesId(i),
    playable: true,
    title,
    index: Number.parseFloat(i.num) || 0,
    etag: fnv1aHex(`${i.id}|${i.num}|${i.date}|${i.img}`),
    fields,
    hints: {
      kind: "comics",
      ctype: "comic",
      title,
      series: i.series,
      aliases: [],
      issue: i.num,
      year: i.began,
    },
  };
  if (i.name) item.summary = i.name;
  const y = Number((i.date || "").slice(0, 4));
  if (y) item.year = y;
  const ts = parseIsoDateToUnix(i.date);
  if (ts) item.released = ts;
  if (i.img)
    item.art = [
      { role: "poster", url: i.img },
      { role: "thumb", url: i.img },
    ];
  return item;
}

// ---- series: the top level, one card per manga or comic series ----

function comicsIssueSeriesId(i: ComicIssue): string {
  return i.sid ? `mts${i.sid}` : `mts-${fnv1aHex(`${i.series}|${i.began}`)}`;
}

export function comicsMangaSeriesItem(s: MangaSeries, settings: PluginSettings): ComicsItem {
  const count = s.vols ? Math.min(s.vols, settings.volumesPerSeries) : 1;
  const fields: Record<string, unknown> = {
    series: s.t,
    authors: s.authors.map((name) => ({ name })),
    type: s.type,
    source: s.vols && !s.done ? "MangaUpdates" : "AniList",
    format: "CBZ",
    language: "English",
  };
  if (s.genres.length) fields.genres = s.genres;
  const item: ComicsItem = {
    id: `al${s.id}`,
    level: "series",
    title: s.t,
    childCount: count,
    leafCount: count,
    etag: fnv1aHex(`${s.id}|${s.vols}|${s.t}|${s.cover}|${count}`),
    fields,
    hints: {
      kind: "comics",
      ctype: "manga",
      series: s.t,
      aliases: s.aliases,
      volumes: s.vols,
      year: s.year,
      authors: s.authors,
    },
  };
  if (s.year) item.year = s.year;
  if (s.sum) item.summary = s.sum;
  if (s.rating) item.rating = Math.round(s.rating) / 10;
  if (s.cover)
    item.art = [
      { role: "poster", url: s.cover },
      { role: "thumb", url: s.cover },
    ];
  return item;
}

export function comicsIssueSeriesItems(issues: ComicIssue[]): ComicsItem[] {
  const groups = new Map<string, ComicIssue[]>();
  for (const i of issues) {
    if (!i.series || !i.num) continue;
    const id = comicsIssueSeriesId(i);
    const g = groups.get(id) || [];
    g.push(i);
    groups.set(id, g);
  }
  const out: ComicsItem[] = [];
  for (const [id, list] of groups) {
    list.sort((a, b) => (Number.parseFloat(b.num) || 0) - (Number.parseFloat(a.num) || 0));
    const newest = list[0];
    const label = newest.began ? `${newest.series} (${newest.began})` : newest.series;
    const item: ComicsItem = {
      id,
      level: "series",
      title: label,
      childCount: list.length,
      leafCount: list.length,
      etag: fnv1aHex(`${id}|${list.map((i) => i.id).join(",")}|${newest.img}`),
      fields: {
        series: label,
        type: "Comic",
        source: "Metron",
        format: "CBZ",
        language: "English",
      },
      hints: {
        kind: "comics",
        ctype: "comic",
        series: newest.series,
        aliases: [],
        year: newest.began,
      },
    };
    if (newest.began) item.year = newest.began;
    const ts = parseIsoDateToUnix(newest.date);
    if (ts) item.released = ts;
    if (newest.img)
      item.art = [
        { role: "poster", url: newest.img },
        { role: "thumb", url: newest.img },
      ];
    out.push(item);
  }
  return out;
}

export function comicsSeriesItems(settings: PluginSettings, quick = false): ComicsItem[] {
  const cat = comicsCatalog(settings, quick);
  return [
    ...cat.manga.map((s) => comicsMangaSeriesItem(s, settings)),
    ...comicsIssueSeriesItems(cat.comics),
  ];
}

// comicsSeriesRows returns the stored rows behind one series card: from the
// chunk the index names when the catalog is stored, otherwise from a quick
// build. Only that series' items are made from them (O(volumes)).
function comicsSeriesRows(
  settings: PluginSettings,
  ref: string,
): { manga?: MangaSeries; issues?: ComicIssue[] } {
  let manga: MangaSeries[] | null = null;
  let comics: ComicIssue[] | null = null;
  const idx = loadIndex(settings);
  const tag = idx?.p[ref];
  if (tag) {
    if (tag.startsWith("m")) manga = loadChunk<MangaSeries>(settings, tag);
    else comics = loadChunk<ComicIssue>(settings, tag);
  }
  if (manga === null && comics === null) {
    const cat = comicsCatalog(settings, true);
    manga = cat.manga;
    comics = cat.comics;
  }
  if (ref.startsWith("al")) {
    const id = Number(ref.slice(2));
    // A series found by search is not in the synced list: read it by id.
    return { manga: (manga || []).find((s) => s.id === id) || comicsMangaById("id", id, settings) };
  }
  if (ref.startsWith("mts")) {
    return { issues: (comics || []).filter((i) => comicsIssueSeriesId(i) === ref) };
  }
  if (ref.startsWith("mt")) {
    const id = Number(ref.slice(2));
    return { issues: (comics || []).filter((i) => i.id === id) };
  }
  return {};
}

export function comicsChildren(parentId: string, settings: PluginSettings): ComicsItem[] {
  const rows = comicsSeriesRows(settings, parentId);
  if (rows.manga) return comicsMangaItems(rows.manga, settings);
  const items: ComicsItem[] = [];
  for (const i of rows.issues || []) {
    const item = comicsIssueItem(i);
    if (item && item.parentId === parentId) items.push(item);
  }
  return items.sort((a, b) => (a.index || 0) - (b.index || 0));
}

export function comicsAllItems(settings: PluginSettings, quick = false): ComicsItem[] {
  const cat = comicsCatalog(settings, quick);
  const out: ComicsItem[] = [];
  for (const s of cat.manga) out.push(...comicsMangaItems(s, settings));
  for (const i of cat.comics) {
    const item = comicsIssueItem(i);
    if (item) out.push(item);
  }
  return out;
}

export function comicsItemDetail(id: string, settings: PluginSettings): ComicsItem | null {
  const vol = /^(al\d+)-v\d+$/.exec(id);
  if (vol) return comicsChildren(vol[1], settings).find((x) => x.id === id) || null;
  if (/^mt\d+$/.test(id)) {
    const rows = comicsSeriesRows(settings, id);
    const issue = rows.issues?.[0];
    return issue ? comicsIssueItem(issue) : null;
  }
  const rows = comicsSeriesRows(settings, id);
  if (rows.manga) return comicsMangaSeriesItem(rows.manga, settings);
  if (rows.issues?.length)
    return comicsIssueSeriesItems(rows.issues).find((x) => x.id === id) || null;
  return null;
}

// ---- live search: names, ids and page links ----

const COMICS_SEARCH_MAX = 400;

// comicsMangaMedia runs one AniList manga query (light novels excluded).
function comicsMangaMedia(
  args: string,
  params: string,
  variables: Record<string, unknown>,
  settings: PluginSettings,
  cacheKey: string,
): MangaSeries[] {
  const adultArg = settings.includeAdultManga ? "" : ",isAdult:false";
  const doc = comicsAniList(
    `query(${params}){Page(page:1,perPage:10){media(type:MANGA${adultArg},format_in:[MANGA,ONE_SHOT],${args}){${COMICS_MANGA_FIELDS}}}}`,
    variables,
    settings,
    `comics:q:${settings.includeAdultManga ? 1 : 0}:${cacheKey}`,
    12 * 3600,
  );
  const media = Array.isArray(doc?.data?.Page?.media) ? doc.data.Page.media : [];
  return media.map(comicsMangaSeries).filter((s): s is MangaSeries => s !== null);
}

function comicsMangaById(
  field: "id" | "idMal",
  id: number,
  settings: PluginSettings,
): MangaSeries | undefined {
  if (!settings.enableManga || !Number.isInteger(id) || id <= 0 || id > 0x7fffffff) return undefined;
  const s = comicsMangaMedia(`${field}:$id`, "$id:Int", { id }, settings, `${field}:${id}`)[0];
  if (s && !s.vols) s.vols = comicsCachedMuVolumes(s.id) || 0;
  return s;
}

// parseComicsQuery recognises an AniList or MyAnimeList manga id or link and
// this library's own ids. Other page links search the words of their name.
export function parseComicsQuery(raw: string): { field?: "id" | "idMal"; id?: number; text: string } {
  const q = String(raw || "").trim();
  let m = /^(?:https?:\/\/)?(?:www\.)?anilist\.co\/manga\/(\d+)(?:[\/?#]|$)/i.exec(q);
  m = m || /^anilist\s*:\s*(\d+)$/i.exec(q) || /^al(\d+)(?:-v\d+)?$/i.exec(q);
  if (m) return { field: "id", id: Number(m[1]), text: "" };
  m = /^(?:https?:\/\/)?(?:www\.)?myanimelist\.net\/manga\/(\d+)(?:[\/?#]|$)/i.exec(q);
  m = m || /^mal\s*:\s*(\d+)$/i.exec(q);
  if (m) return { field: "idMal", id: Number(m[1]), text: "" };
  m = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}\/([^?#\s]*)/i.exec(q);
  if (m) {
    const parts = m[1].split("/").filter(Boolean);
    const last = parts.length > 1 ? parts[parts.length - 1] : "";
    return { text: /[a-z]{2}/i.test(last) ? last.replace(/[-_+]+/g, " ").trim() : "" };
  }
  return { text: q };
}

// comicsSearch finds manga by name, id or link. The series come first, then
// the volumes inside them, so a found series opens with its volumes.
export function comicsSearch(query: string, settings: PluginSettings): ComicsItem[] {
  if (!settings.enableManga) return [];
  const ref = parseComicsQuery(query);
  let found: MangaSeries[] = [];
  if (ref.field && ref.id) {
    const s = comicsMangaById(ref.field, ref.id, settings);
    if (s && !s.vols && settings.enableMangaUpdates) s.vols = comicsMuVolumes(s, settings);
    if (s) found = [s];
  } else if (ref.text.length >= 2 && ref.text.length <= 200) {
    found = comicsMangaMedia(
      "search:$q,sort:SEARCH_MATCH",
      "$q:String",
      { q: ref.text },
      settings,
      `s:${fnv1aHex(ref.text.toLowerCase())}`,
    );
    for (const s of found) if (!s.vols) s.vols = comicsCachedMuVolumes(s.id) || 0;
  }
  const series: ComicsItem[] = [];
  const volumes: ComicsItem[] = [];
  for (const s of found) {
    const inside = comicsMangaItems(s, settings);
    // Never list a series whose volumes would not fit; the first always goes.
    if (series.length > 0 && series.length + 1 + volumes.length + inside.length > COMICS_SEARCH_MAX) continue;
    series.push(comicsMangaSeriesItem(s, settings));
    volumes.push(...inside);
  }
  return [...series, ...volumes].slice(0, COMICS_SEARCH_MAX);
}

// ---- release matching ----

export function isComicsItem(item: unknown): boolean {
  return (item as ComicsItem | null)?.hints?.kind === "comics";
}

export function comicsQueries(item: ComicsItem): string[] {
  const h = item.hints;
  const out: string[] = [];
  const add = (q: unknown) => {
    const s = String(q || "")
      .replace(/[:"'?!()#]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (s && !out.some((x) => x.toLowerCase() === s.toLowerCase()) && out.length < 4) out.push(s);
  };
  if (h.ctype === "comic") {
    add(`${h.series} ${String(h.issue).padStart(3, "0")}`);
    add(`${h.series} ${h.issue}`);
    return out;
  }
  if ((h.volumes || 0) > 0) {
    add(`${h.series} v${String(h.volume).padStart(2, "0")}`);
    // Publisher releases are named "Kodansha - Series 13 (2021)".
    add(`${h.series} ${h.volume}`);
    // VIZ and other official releases are named "Series Vol.05".
    add(`${h.series} Vol ${String(h.volume).padStart(2, "0")}`);
  }
  add(h.series);
  for (const a of h.aliases || []) {
    if ((h.volumes || 0) > 0) add(`${a} v${String(h.volume).padStart(2, "0")}`);
  }
  return out;
}

// Publishers that lead official digital release names ("Kodansha - ...").
const COMICS_PUBLISHER_PREFIX =
  /^ (kodansha( comics| usa)?|yen press|viz( media)?|seven seas( entertainment)?|dark horse( comics| manga)?|square enix( manga)?|vertical( comics)?|tokyopop|j novel club|ghost ship|udon( entertainment)?|denpa|one peace( books)?|titan( comics| manga)?|marvel( comics)?|dc( comics)?|image( comics)?|boom( studios)?|idw( publishing)?|webtoon|tappytoon|manta|tapas|ize press|azuki|inky pen|kodansha comics) /;

// Release words that say nothing about which book it is.
const COMICS_FILLER = new Set([
  "digital",
  "english",
  "eng",
  "ebook",
  "comic",
  "comics",
  "cbz",
  "pdf",
  "epub",
  "hybrid",
  "retail",
  "official",
  "complete",
]);

const isYearToken = (t: string) => /^y\d{4}$/.test(t);

// comicsVolumeAt reads a volume number at toks[i] ("v12", "vol 12", "12").
function comicsVolumeAt(toks: string[], i: number): { n: number; next: string } | null {
  const t = toks[i];
  if (!t) return null;
  const m = /^v(?:ol)?(\d{1,3})$/.exec(t);
  if (m) return { n: Number(m[1]), next: toks[i + 1] || "" };
  if ((t === "vol" || t === "volume" || t === "v") && /^\d{1,3}$/.test(toks[i + 1] || ""))
    return { n: Number(toks[i + 1]), next: toks[i + 2] || "" };
  if (/^\d{1,3}$/.test(t)) return { n: Number(t), next: toks[i + 1] || "" };
  return null;
}

// comicsMatch returns "" when releaseName is this volume or issue, otherwise why not.
export function comicsMatch(item: ComicsItem, releaseName: unknown): string {
  const h = item.hints;
  let name =
    " " +
    comicsWords(
      String(releaseName || "")
        .replace(/\[[^\]]*\]/g, " ")
        // A (year) is kept as a token: it tells comic runs apart
        // ("Batman (2016)" is not "Batman (1940)").
        .replace(/\((\d{4})\)/g, " y$1 ")
        .replace(/\([^)]*\)/g, " "),
    ) +
    " ";
  if (!name.trim()) return "empty release title";
  // Official digital releases often lead with the publisher:
  // "Kodansha - Attack on Titan 13 (2021)". Only known publishers are skipped,
  // so another series in front still fails the series-first rule below.
  name = name.replace(COMICS_PUBLISHER_PREFIX, " ");
  let rest = "";
  let found = false;
  for (const t of [h.series, ...(h.aliases || [])]) {
    const w = comicsWords(t);
    if (!w) continue;
    // The series starts the release name: "Attack on Titan v12", never
    // "Attack on Titan - Before the Fall v12" (another series).
    if (name.indexOf(" " + w + " ") === 0) {
      rest = name.slice(w.length + 2);
      found = true;
      break;
    }
  }
  if (!found) return "series title does not match";
  const toks = rest.split(" ").filter(Boolean);
  if (h.ctype === "comic") {
    let i = 0;
    if (toks[i] && isYearToken(toks[i])) {
      const year = Number(toks[i].slice(1));
      if (h.year && year !== h.year) return `different series run (${year})`;
      i++;
    }
    if (toks[i] && /^v\d{1,2}$/.test(toks[i])) i++;
    if (toks[i] && /^(annual|special|tpb|hc|omnibus)$/.test(toks[i])) return "not a single issue";
    const m = toks[i] ? /^(\d{1,4})(?:p(\d{1,2}))?$/.exec(toks[i]) : null;
    if (!m) return "issue number missing";
    const n = Number(m[2] ? `${m[1]}.${m[2]}` : m[1]);
    if (n !== Number.parseFloat(String(h.issue))) return `different issue (${n})`;
    if (toks[i + 1] && /^\d{1,4}$/.test(toks[i + 1])) return "several issues";
    return "";
  }
  if (toks.some((t) => /^c\d{2,4}$/.test(t) || t === "chapter" || t === "ch"))
    return "chapter release, not a volume";
  // A year right after the series ("Series (2021) v01") is not a volume.
  let start = 0;
  while (toks[start] && isYearToken(toks[start])) start++;
  if (!((h.volumes || 0) > 0)) {
    // The volume count is unknown (an ongoing series AniList lists without
    // one), so the item stands for the series' first book: the bare series
    // name or its volume 1, never another volume or a spin-off.
    let i = start;
    while (toks[i] && (COMICS_FILLER.has(toks[i]) || isYearToken(toks[i]))) i++;
    if (!toks[i]) return "";
    const v = comicsVolumeAt(toks, i);
    if (!v) return "another series or a spin-off";
    if (/^v?\d{1,3}$/.test(v.next)) return "several volumes";
    return v.n === 1 ? "" : `volume ${v.n} of a series listed as one book`;
  }
  // The volume follows the series directly ("v12", "vol 12", "012"):
  // words in between name a different series or a spin-off.
  const v = comicsVolumeAt(toks, start);
  if (!v) return "volume number missing";
  if (/^v?\d{1,3}$/.test(v.next)) return "several volumes";
  if (v.n !== Number(h.volume)) return `different volume (${v.n})`;
  return "";
}

export function comicsScore(
  item: ComicsItem,
  cand: { title?: string; cached?: boolean; nzbUrl?: string },
): { score: number; rejected: boolean; reasons: string[] } {
  const title = String(cand.title || "");
  const why = comicsMatch(item, title);
  if (why) return { score: 0.05, rejected: true, reasons: [why] };
  // Ether reads CBZ, PDF and EPUB, not CBR (RAR): a CBR-only release is no use.
  if (/\bcbr\b/i.test(title) && !/\bcbz\b/i.test(title))
    return { score: 0.05, rejected: true, reasons: ["CBR only: Ether reads CBZ, not CBR"] };
  let score = 0.78;
  const reasons = [
    item.hints.ctype === "comic" ? "series and issue match" : "series and volume match",
  ];
  if (/\bcbz\b/i.test(title)) {
    score += 0.06;
    reasons.push("CBZ");
  }
  if (/\bdigital\b/i.test(title)) {
    score += 0.04;
    reasons.push("digital release");
  }
  if (cand.cached) {
    score += 0.06;
    reasons.push("debrid cached");
  } else if (cand.nzbUrl) {
    score += 0.04;
    reasons.push("usenet nzb");
  }
  const clamped = Math.max(0, Math.min(1, Math.round(score * 1e3) / 1e3));
  return { score: clamped, rejected: clamped < 0.45, reasons };
}

// ---- status page ----

// comicsStatusCounts reads the stored catalog's index (no chunks): how many
// manga series, comic series and comic issues the last build stored.
export function comicsStatusCounts(
  settings: PluginSettings,
): { manga: number; comicSeries: number; issues: number } | null {
  const idx = loadIndex(settings);
  if (!idx) return null;
  let manga = 0;
  let comicSeries = 0;
  let issues = 0;
  for (const key of Object.keys(idx.p)) {
    if (key.startsWith("al")) manga++;
    else if (key.startsWith("mts")) comicSeries++;
    else if (key.startsWith("mt")) issues++;
  }
  return { manga, comicSeries, issues };
}

// comicsConnectivityChecks makes one small request to each enabled comics
// source; Metron's uses the owner's sign-in, so a wrong password shows here.
export function comicsConnectivityChecks(
  settings: PluginSettings,
): Array<{ source: string; ok: boolean; note: string }> {
  const checks: Array<{ source: string; ok: boolean; note: string }> = [];
  const ok = (status: number) => status >= 200 && status < 300;
  if (settings.enableManga) {
    const r = fetchText(COMICS_ANILIST, {
      provider: "anilist",
      settings,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "{Media(id:1,type:MANGA){id}}" }),
    });
    checks.push({ source: "AniList", ok: Boolean(r && ok(r.status)), note: r ? `HTTP ${r.status}` : "Unreachable" });
    if (settings.enableMangaUpdates) {
      const mu = fetchText(`${COMICS_MU}/series/search`, {
        provider: "mangaupdates",
        settings,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ search: "Berserk", perpage: 1 }),
      });
      checks.push({
        source: "MangaUpdates",
        ok: Boolean(mu && ok(mu.status)),
        note: mu ? `HTTP ${mu.status}` : "Unreachable",
      });
    }
  }
  if (settings.metronUser && settings.metronPassword) {
    const r = fetchText(`${COMICS_METRON}/publisher/?page=1`, {
      provider: "metron",
      settings,
      headers: {
        Authorization: "Basic " + base64Utf8(`${settings.metronUser}:${settings.metronPassword}`),
        Accept: "application/json",
      },
    });
    checks.push({
      source: "Metron",
      ok: Boolean(r && ok(r.status)),
      note: !r
        ? "Unreachable"
        : r.status === 401 || r.status === 403
          ? `Sign-in rejected (HTTP ${r.status})`
          : `HTTP ${r.status}`,
    });
  }
  return checks;
}
