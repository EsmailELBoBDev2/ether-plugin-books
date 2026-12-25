# Changelog

## 1.2.6

- The publisher is shown on a book's page and can be opened as a list.

## 1.2.5

- Search finds one exact book or audiobook from an ISBN, a catalogue id or a page link, and an author, narrator or series by name, id or link.
- Comics & Manga search now asks AniList too: by name, by an AniList or MyAnimeList manga id (`anilist:30002`, `mal:2`) or link, and by a MangaUpdates link. A series found this way opens with its volumes.

## 1.1.0

- New **Comics & Manga** library: one card per series with its volumes or issues inside. Manga, manhwa and manhua come from AniList (volume counts for ongoing series from MangaUpdates); western comics from Metron with a free account. Volumes are found through Ether's indexers in the comics category (7030) and read as CBZ, PDF or EPUB.
- Comics release matching requires the series name at the start and the wanted volume right after it, so spin-offs, other editions, multi-volume packs and chapter releases are rejected.
- New settings group "Comics & Manga"; new network hosts `graphql.anilist.co`, `api.mangaupdates.com` and `metron.cloud`; new secret `metron_password`.
- Metron sign-in builds its Basic auth header with a pure-JS Base64 encoder; Ether's runtime has no `btoa`. `/ether/health` reports `encoding: ok` to prove it in the hosted runtime.
- The comics catalog is stored as an index plus chunks, each well under the 256 KiB KV value cap, so a 1000-title list is cached. A series' volumes are built from its own chunk only, and a quick build (series browse or item detail on a cold cache) reads the MangaUpdates volume counts and Metron issue lists earlier syncs stored.
- Comics default to CBZ: the fallback type of a release that names no format, file selection (CBZ over PDF over EPUB) and an archive without a named format. A CBR-only release is rejected.
- New setting `comics_categories`. Changing MangaUpdates or the Metron password now rebuilds the catalog.
- Matching: a series without a volume count accepts its bare name or volume 1 and rejects spin-offs; a comic run's `(year)` must match the run; decimal issues (`#1.5`) match; titles fold accents and apostrophes like the rest of the plugin.
- A complete catalog is kept 8h (past the 6h refresh); one waiting on MangaUpdates counts 30 min. Shelf labels use `$t:` keys.
- One catalog build looks up at most 12 MangaUpdates volume counts (45 s), so a sync never holds a runtime slot for minutes; later builds continue from the stored counts.
- The status page lists AniList, MangaUpdates and Metron with synced counts, and Test connections checks each, including the Metron sign-in.
