// Recognises an exact-item reference typed into search: an ISBN, an upstream
// catalogue id, a provider page link, or one of this plugin's own item ids.
// Pure parsing only; curated.ts resolves the reference against the providers.

export type BookRef =
  | { type: "isbn"; isbn: string }
  | { type: "ol-work"; id: string }
  | { type: "ol-edition"; id: string }
  | { type: "asin"; asin: string }
  | { type: "hardcover-slug"; slug: string }
  | { type: "librivox-id"; id: string }
  | { type: "librivox-slug"; slug: string }
  | { type: "standard-ebooks"; slug: string }
  | { type: "gutenberg"; id: string }
  | { type: "item"; id: string; kind: "books" | "audiobooks" }
  // Catalogue ids Open Library indexes on its works.
  | { type: "ol-key"; field: "oclc" | "lccn" | "id_goodreads"; value: string }
  // References that name a list: a person's works, a series in order, a subject
  // or a publisher.
  | { type: "ol-author"; id: string }
  | { type: "ol-subject"; name: string }
  | { type: "ol-publisher"; name: string }
  | { type: "person"; role: "author" | "narrator"; name: string }
  | { type: "series"; name: string }
  | { type: "audible-series"; asin: string; name?: string }
  | { type: "hardcover-author"; slug: string }
  | { type: "hardcover-series"; slug: string }
  | { type: "librivox-author"; id: string }
  | { type: "gutenberg-author"; id: string }
  | { type: "se-author"; slug: string }
  // A search-page link: only its search words are used.
  | { type: "text" };

export interface ParsedBookQuery {
  ref: BookRef;
  // True when the query was a page link (never worth a free-text search as typed).
  isLink: boolean;
  // Words taken from a link slug, searched as text when the exact lookup misses.
  fallbackText?: string;
}

export function isValidIsbn(raw: string): boolean {
  const s = raw.toUpperCase();
  if (/^\d{9}[\dX]$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      const v = s[i] === "X" ? 10 : s.charCodeAt(i) - 48;
      sum += v * (10 - i);
    }
    return sum % 11 === 0;
  }
  if (/^\d{13}$/.test(s)) {
    if (!s.startsWith("978") && !s.startsWith("979")) return false;
    let sum = 0;
    for (let i = 0; i < 13; i++) {
      sum += (s.charCodeAt(i) - 48) * (i % 2 === 0 ? 1 : 3);
    }
    return sum % 10 === 0;
  }
  return false;
}

function slugWords(slug: string): string | undefined {
  const words = slug
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return words.length >= 3 ? words : undefined;
}

// Turns a URL slug such as "Brandon-Sanderson" or "J_K_Rowling" into words.
function slugName(slug: string): string | undefined {
  const words = decodeURIComponentSafe(slug)
    .replace(/\+/g, " ")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return words.length >= 2 && /\p{L}/u.test(words) ? words : undefined;
}

function queryParam(query: string, name: string): string | undefined {
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0 || part.slice(0, eq) !== name) continue;
    const value = decodeURIComponentSafe(part.slice(eq + 1).replace(/\+/g, " ")).trim();
    if (value) return value;
  }
  return undefined;
}

// LCCN normalisation as the Library of Congress defines it: drop spaces and a
// trailing revision, and pad the serial after a hyphen to six digits.
export function normalizeLccn(raw: string): string | null {
  let s = raw.replace(/\s+/g, "").replace(/\/.*$/, "").toLowerCase();
  const hy = s.indexOf("-");
  if (hy > 0) {
    const serial = s.slice(hy + 1);
    if (!/^\d{1,6}$/.test(serial)) return null;
    s = s.slice(0, hy) + serial.padStart(6, "0");
  }
  return /^[a-z]{0,3}\d{8,10}$/.test(s) ? s : null;
}

const LIBRIVOX_RESERVED = new Set([
  "api",
  "search",
  "author",
  "reader",
  "group",
  "pages",
  "category",
  "categories",
  "forum",
  "wp-content",
  "wp-admin",
  "collections",
  "rss",
  "feed",
  "uploads",
]);

function parseLink(host: string, path: string, query: string): ParsedBookQuery | null {
  const h = host.toLowerCase().replace(/^(?:www|m)\./, "");

  if (h === "openlibrary.org") {
    let m = /^\/authors\/(OL\d+A)\b/i.exec(path);
    if (m) return { ref: { type: "ol-author", id: m[1].toUpperCase() }, isLink: true };
    m = /^\/subjects\/(?:place:|person:|time:)?([^/]+)/i.exec(path);
    if (m) {
      const name = slugName(m[1]);
      if (name) return { ref: { type: "ol-subject", name }, isLink: true, fallbackText: name };
    }
    m = /^\/publishers\/([^/]+)/i.exec(path);
    if (m) {
      const name = slugName(m[1]);
      if (name) return { ref: { type: "ol-publisher", name }, isLink: true, fallbackText: name };
    }
    m = /^\/works\/(OL\d+W)\b/i.exec(path);
    if (m) return { ref: { type: "ol-work", id: m[1].toUpperCase() }, isLink: true };
    m = /^\/books\/(OL\d+M)\b/i.exec(path);
    if (m) return { ref: { type: "ol-edition", id: m[1].toUpperCase() }, isLink: true };
    m = /^\/isbn\/([\dXx-]+)/.exec(path);
    if (m) {
      const isbn = m[1].replace(/-/g, "").toUpperCase();
      if (isValidIsbn(isbn)) return { ref: { type: "isbn", isbn }, isLink: true };
    }
    return null;
  }

  if (/^audible\.[a-z.]+$/.test(h)) {
    const segs = path.split("/").filter(Boolean);
    const kindAt = segs.findIndex((s) => s === "author" || s === "series" || s === "search");
    if (kindAt >= 0 && segs[kindAt] === "search") {
      const narrator = queryParam(query, "searchNarrator");
      if (narrator) return { ref: { type: "person", role: "narrator", name: narrator }, isLink: true };
      const author = queryParam(query, "searchAuthor");
      if (author) return { ref: { type: "person", role: "author", name: author }, isLink: true };
      const words = queryParam(query, "keywords") || queryParam(query, "searchTitle");
      return words ? { ref: { type: "text" }, isLink: true, fallbackText: words } : null;
    }
    if (kindAt >= 0 && segs[kindAt] === "author") {
      const name = segs[kindAt + 1] && !/^[A-Z0-9]{10}$/.test(segs[kindAt + 1]) ? slugName(segs[kindAt + 1]) : undefined;
      return name ? { ref: { type: "person", role: "author", name }, isLink: true, fallbackText: name } : null;
    }
    if (kindAt >= 0 && segs[kindAt] === "series") {
      const rest = segs.slice(kindAt + 1);
      const asin = rest.find((x) => /^[A-Za-z0-9]{10}$/.test(x) && /\d/.test(x));
      const nameSlug = rest.find((x) => x !== asin);
      const name = nameSlug ? slugName(nameSlug.replace(/-(?:Audiobooks?|H(?:ö|oe)rb(?:ü|ue)cher)$/i, "")) : undefined;
      if (!asin) return name ? { ref: { type: "series", name }, isLink: true, fallbackText: name } : null;
      return { ref: { type: "audible-series", asin: asin.toUpperCase(), name }, isLink: true, fallbackText: name };
    }
    const at = segs.findIndex((s) => s === "pd" || s === "ac");
    const asinParam = /(?:^|&)asin=([A-Za-z0-9]{10})(?:&|$)/.exec(query);
    let asin: string | undefined;
    let titleSlug: string | undefined;
    if (at >= 0) {
      const rest = segs.slice(at + 1);
      for (let i = rest.length - 1; i >= 0; i--) {
        if (/^[A-Za-z0-9]{10}$/.test(rest[i]) && /\d/.test(rest[i])) {
          asin = rest[i].toUpperCase();
          titleSlug = rest.slice(0, i).join("-") || undefined;
          break;
        }
      }
    }
    if (!asin && asinParam) asin = asinParam[1].toUpperCase();
    if (!asin) return null;
    const fallbackText = titleSlug
      ? slugWords(decodeURIComponentSafe(titleSlug).replace(/-(?:audiobook|podcast)$/i, ""))
      : undefined;
    return { ref: { type: "asin", asin }, isLink: true, fallbackText };
  }

  if (h === "hardcover.app") {
    const list = /^\/(authors|series)\/([a-z0-9][a-z0-9-]{0,200})(?:\/|$)/i.exec(path);
    if (list) {
      const slug = list[2].toLowerCase();
      return {
        ref: list[1].toLowerCase() === "authors" ? { type: "hardcover-author", slug } : { type: "hardcover-series", slug },
        isLink: true,
        fallbackText: slugWords(slug),
      };
    }
    const m = /^\/books\/([a-z0-9][a-z0-9-]{0,200})(?:\/|$)/i.exec(path);
    if (!m) return null;
    const slug = m[1].toLowerCase();
    return { ref: { type: "hardcover-slug", slug }, isLink: true, fallbackText: slugWords(slug) };
  }

  if (h === "librivox.org") {
    const idParam = /(?:^|&)id=(\d+)(?:&|$)/.exec(query);
    if (path.startsWith("/api/") && idParam) {
      return { ref: { type: "librivox-id", id: idParam[1] }, isLink: true };
    }
    const author = /^\/author\/(\d{1,9})\/?$/i.exec(path);
    if (author) return { ref: { type: "librivox-author", id: author[1] }, isLink: true };
    const m = /^\/([a-z0-9][a-z0-9-]{2,200})\/?$/i.exec(path);
    if (!m || LIBRIVOX_RESERVED.has(m[1].toLowerCase())) return null;
    const slug = m[1].toLowerCase();
    const titlePart = slug.split("-by-")[0].replace(/-(?:v|version)-?\d+$/, "");
    return { ref: { type: "librivox-slug", slug }, isLink: true, fallbackText: slugWords(titlePart) };
  }

  if (h === "standardebooks.org") {
    const author = /^\/ebooks\/([a-z0-9][a-z0-9-]*)\/?$/i.exec(path);
    if (author) {
      const slug = author[1].toLowerCase();
      return { ref: { type: "se-author", slug }, isLink: true, fallbackText: slugWords(slug) };
    }
    const m = /^\/ebooks\/([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)(?:\/([a-z0-9][a-z0-9_-]*))?(?:\/|$)/i.exec(path);
    if (!m) return null;
    const parts = [m[1], m[2]];
    if (m[3] && m[3] !== "downloads" && m[3] !== "text") parts.push(m[3]);
    const slug = parts.join("/").toLowerCase();
    return { ref: { type: "standard-ebooks", slug }, isLink: true, fallbackText: slugWords(m[2]) };
  }

  if (h === "gutenberg.org" || h === "gutenberg.net") {
    const author = /^\/ebooks\/author\/(\d{1,7})\/?$/i.exec(path);
    if (author) return { ref: { type: "gutenberg-author", id: author[1] }, isLink: true };
    const m = /^\/(?:ebooks|cache\/epub|files)\/(\d+)(?:[/.-]|$)/i.exec(path);
    if (!m) return null;
    return { ref: { type: "gutenberg", id: m[1] }, isLink: true };
  }

  // Goodreads is never fetched: its book ids resolve through Open Library, and
  // author and series links search the name they carry.
  if (h === "goodreads.com") {
    let m = /^\/(?:book\/show|work\/editions)\/(\d{1,12})(?:[.-]([^/]*))?/i.exec(path);
    if (m && path.startsWith("/book/")) {
      const words = m[2] ? slugWords(decodeURIComponentSafe(m[2])) : undefined;
      return { ref: { type: "ol-key", field: "id_goodreads", value: m[1] }, isLink: true, fallbackText: words };
    }
    m = /^\/author\/(?:show|list)\/\d+[.-]([^/]+)/i.exec(path);
    if (m) {
      const name = slugName(m[1]);
      return name ? { ref: { type: "person", role: "author", name }, isLink: true, fallbackText: name } : null;
    }
    m = /^\/series\/\d+[.-]([^/]+)/i.exec(path);
    if (m) {
      const name = slugName(m[1]);
      return name ? { ref: { type: "series", name }, isLink: true, fallbackText: name } : null;
    }
    return null;
  }

  // WorldCat and the Library of Congress permalink service carry OCLC numbers
  // and LCCNs, which Open Library indexes.
  if (h === "worldcat.org" || h === "search.worldcat.org") {
    const m = /^\/(?:[a-z]{2}\/)?(?:oclc|title)\/(?:[^/]+\/oclc\/)?(\d{1,12})(?:\/|$)/i.exec(path);
    return m ? { ref: { type: "ol-key", field: "oclc", value: String(Number(m[1])) }, isLink: true } : null;
  }
  if (h === "lccn.loc.gov") {
    const lccn = normalizeLccn(decodeURIComponentSafe(path.slice(1)));
    return lccn ? { ref: { type: "ol-key", field: "lccn", value: lccn }, isLink: true } : null;
  }

  // Amazon print books use the ISBN-10 as their ASIN.
  if (/^amazon\.[a-z.]+$/.test(h)) {
    const m = /\/(?:dp|gp\/product|exec\/obidos\/ASIN)\/([0-9]{9}[0-9Xx])(?:[/?]|$)/.exec(path + "/");
    if (m && isValidIsbn(m[1].toUpperCase())) {
      return { ref: { type: "isbn", isbn: m[1].toUpperCase() }, isLink: true };
    }
    return null;
  }

  return null;
}

// "author: Name", "narrator: Name", "series: Name" and catalogue-id prefixes
// such as "oclc: 41272049", "lccn: 2001016431" or "goodreads: 3".
function parsePrefixed(q: string): ParsedBookQuery | null {
  const m = /^(author|by|narrator|narrated by|read by|reader|series|oclc|lccn|goodreads|olid)\s*:\s*(.+)$/i.exec(q);
  if (!m) return null;
  const key = m[1].toLowerCase();
  const value = m[2].trim();
  if (!value) return null;
  switch (key) {
    case "author":
    case "by":
      return { ref: { type: "person", role: "author", name: value }, isLink: false, fallbackText: value };
    case "narrator":
    case "narrated by":
    case "read by":
    case "reader":
      return { ref: { type: "person", role: "narrator", name: value }, isLink: false, fallbackText: value };
    case "series":
      return { ref: { type: "series", name: value }, isLink: false, fallbackText: value };
    case "oclc": {
      const n = value.replace(/^(?:ocm|ocn|on)/i, "");
      return /^\d{1,12}$/.test(n) ? { ref: { type: "ol-key", field: "oclc", value: String(Number(n)) }, isLink: false } : null;
    }
    case "lccn": {
      const lccn = normalizeLccn(value);
      return lccn ? { ref: { type: "ol-key", field: "lccn", value: lccn }, isLink: false } : null;
    }
    case "goodreads":
      return /^\d{1,12}$/.test(value)
        ? { ref: { type: "ol-key", field: "id_goodreads", value }, isLink: false }
        : null;
    case "olid": {
      const id = /^(OL\d+)([WMA])$/i.exec(value);
      if (!id) return null;
      const olid = `${id[1].toUpperCase()}${id[2].toUpperCase()}`;
      const t = id[2].toUpperCase();
      return {
        ref: t === "W" ? { type: "ol-work", id: olid } : t === "M" ? { type: "ol-edition", id: olid } : { type: "ol-author", id: olid },
        isLink: false,
      };
    }
  }
  return null;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const OWN_ID_RE =
  /^(?:(ol-OL\d+W)|(hc-\d+)|(hca-\d+)|(aud-[A-Z0-9]{10})|(lv-\d+)|(gutenberg-\d+)|(se-[a-z0-9]+(?:[-_][a-z0-9]+){2,}))$/;

export function parseBookQuery(input: string): ParsedBookQuery | null {
  const q = (input || "").trim().replace(/^[<"'(]+|[>"')]+$/g, "").trim();
  if (!q || q.length > 400) return null;

  // Page links, with or without scheme.
  const link = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(\/[^?#\s]*)?(?:\?([^#\s]*))?(?:#\S*)?$/i.exec(q);
  if (link && (link[2] || /^https?:\/\//i.test(q))) {
    return parseLink(link[1], link[2] || "/", link[3] || "");
  }

  const own = OWN_ID_RE.exec(q);
  if (own) {
    const audio = Boolean(own[3] || own[4] || own[5]);
    return { ref: { type: "item", id: q, kind: audio ? "audiobooks" : "books" }, isLink: false };
  }

  const prefixed = parsePrefixed(q);
  if (prefixed) return prefixed;

  let m = /^(OL\d+)([WMA])$/i.exec(q);
  if (m) {
    const id = `${m[1].toUpperCase()}${m[2].toUpperCase()}`;
    const t = m[2].toUpperCase();
    return {
      ref: t === "W" ? { type: "ol-work", id } : t === "M" ? { type: "ol-edition", id } : { type: "ol-author", id },
      isLink: false,
    };
  }

  const isbnText = q.replace(/^isbn(?:-1[03])?\s*:?\s*/i, "");
  if (/^[\dXx][\dXx\s-]{8,20}$/.test(isbnText)) {
    const isbn = isbnText.replace(/[\s-]/g, "").toUpperCase();
    if (isValidIsbn(isbn)) return { ref: { type: "isbn", isbn }, isLink: false };
  }

  m = /^(B0[A-Z0-9]{8})$/i.exec(q);
  if (m && /\d/.test(q.slice(2))) {
    return { ref: { type: "asin", asin: m[1].toUpperCase() }, isLink: false };
  }

  return null;
}

// Which media kind a reference can produce an item for. "both" means the
// provider serves either kind (Hardcover, ISBNs).
export function refKind(ref: BookRef): "books" | "audiobooks" | "both" {
  switch (ref.type) {
    case "ol-work":
    case "ol-edition":
    case "ol-key":
    case "ol-subject":
    case "ol-publisher":
    case "standard-ebooks":
    case "se-author":
    case "gutenberg":
    case "gutenberg-author":
      return "books";
    case "asin":
    case "audible-series":
    case "librivox-id":
    case "librivox-slug":
    case "librivox-author":
      return "audiobooks";
    case "person":
      return ref.role === "narrator" ? "audiobooks" : "both";
    case "item":
      return ref.kind;
    default:
      return "both";
  }
}
