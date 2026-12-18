# Offline Sites

Build a small wiki or site as a tree of pages with headings, lists, links between pages, external links and images. Edit drafts on any linked device, preview them locally, then **Publish** a versioned, immutable release. Readers on linked devices browse the published version, including its images, after the publishing device goes away. Drafts and releases are separate: editing a draft never changes what readers see until the next publish. **Share** gives other people (not just your own devices) the published versions, read only, through a reader space, and each later publish reaches them by itself.

For example, a wiki published on the Mac can be opened and navigated on the phone after the Mac disconnects, including an image and a link to another page.

## Features

- A page tree with subpages, reordering, indenting, a home page, trash and restore.
- A simple, safe page text format with headings, bold, lists, links, images and dividers, and a live preview.
- Versioned publishing. Readers see the newest release that has fully arrived, never a half-arrived one.
- Images from a file, Drive or Photos, fetched automatically from whichever linked device holds them.
- **Share** with other people by device address or from Contacts, with **Remove** and **Stop updating**, and a read-only **Shared with me** view on the receiving side.
- Page text is never treated as HTML, and link targets are checked against an allow-list.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=sites-a and ?profile=sites-b
```

Link the two profiles from **Devices**, then open **Sites** in both. On A choose **Sample wiki**, then **Publish**. On B pick the site and choose **Published**. The image arrives by itself, and the page links navigate.

**Sharing with another person.** Open two profiles that are **not** linked, for example `?profile=alice` and `?profile=bob`, and choose **Create workspace on this device** in Sites on each. On Bob, copy **Your address**. On Alice, publish a site, choose **Share**, paste the address and choose **Share** (both tabs stay open; tabs on one origin reach each other over BroadcastChannel). Bob's site menu then lists it under **Shared with me (read only)**.

## Using it

- **Draft** (web): a page tree (add page or subpage, move up or down, indent or outdent, set as home, trash and restore), a title, a text area with **Heading**, **List**, **Link to page…** and **Image** helpers, and a live preview using the same renderer as readers. **Images** lists the site's images, assets selected in Drive or Photos while Sites is open, and a labelled example image.
- **Publish** is enabled when the draft differs from the current release and has no problems. Problems include an image that no linked device holds or that is not in the site's assets, an over-long page, or no pages. Warnings cover links to unpublished pages and refused link targets.
- **Published** (web and iPhone): the release's page tree and pages. While a newer release is still arriving, a banner says what is missing, for example "Version 3 is arriving: 1 image to go (Missing: device 4f2a… is away). Showing version 2." with **Fetch now**. Images show **On this device**, **Receiving from …**, **Waiting for …**, or a plain-language **Missing: …** reason with **Retry**.
- **iPhone** opens a site in **Read** mode. **Edit** offers page selection, title, body text, links to other pages, **Choose from Drive/Photos** for images, and **Publish**. **Share** opens the same sharing screen as on the web.
- **Share** (web bar and iPhone site screen) shares published versions with another person. Choose a reader space (this site's existing ones, a reader space made for another of your sites, or **New reader space…**, named "<title> readers"), type the person's device address or **Choose from Contacts**, and **Share**. It creates the space if needed, invites the address (their device must be in reach, for up to 20 s), copies the current release in and records the space on the site. Your own address and linked devices are refused. **Shared with** lists each reader space with its members, named from Contacts cards where an address is on one, each with **Remove**, and **Stop updating** (later publishes are no longer copied there). A space this device is not in reads "Managed by the device that created this space". Share is refused until the site is published.
- **Re-sharing.** Publishing re-shares into every reader space of the site this device is in, so readers move to the new release. A publish from another linked device that is not in the reader space is copied by the member device when Sites is open there.
- **Shared with me** (reader mode) lists group spaces that hold a published site that is not one of your own. On the web they are an option group in the site menu; on the iPhone a list under the address line. Such a site opens read only, with a **Read only** badge, "Shared with you by … in "…"", and the published reader alone: no Draft tab, editor, Publish or Share. Spaces this device was removed from stay listed with "You are no longer in this reader space", showing the last version received.
- **Your address** (web head, iPhone list) shows this device's address with **Copy**, to give to someone who wants to share a site with you.

Page text format (`shared/markup.ts`):

```text
# Heading    ## Smaller    ### Smallest
A paragraph with **bold**, a [page link](page:<pageId>) and an [external link](https://example.org).
- A list item
![Caption](asset:<sha256>)        an image, on a line of its own
---                               a divider
```

## Code layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, IDs, limits, parsing and validation of sites, pages, manifests and snapshots, and `asset.selected` validation |
| `shared/markup.ts` | The page text format, parsed into structured blocks. Link target allow-list |
| `shared/tree.ts` | Page tree: sibling order, deterministic cycle breaking, up/down/indent/outdent plans |
| `shared/store.ts` | Portable operations: sites, pages, moves, trash, images, Drive/Photos assets, draft checks, publish |
| `shared/view.ts` | Pure rule for which release a reader sees (the target, or the previous complete one) |
| `shared/assets.ts` | Image availability states and the transfer tracker over `workspace.files` (`files.has` to probe; linked devices in the personal space, members via `fetchSharedImage` in a reader space) |
| `shared/site.ts` | `SiteModel` controller for one open site: draft, releases, snapshots, automatic image fetches, holder-record withdrawal, re-sharing after publish. Read only (`readOnly`) over a reader space. No React, DOM or React Native imports |
| `shared/editor.ts` | `BodyEditor`: writes each change to the collaborative text, rebases over concurrent edits, flushes on a throttle and on close |
| `shared/hooks.ts` | React hooks for both screens (`useSites`, `useSite`, `useBody`, `useAssetInbox`, `useImageSource`, `useSharedSites`, `useReaderSync`, `useSharing`, `useAddressNames`), connection label |
| `shared/sha256.ts`, `shared/png.ts` | SHA-256 of text, re-exported from the shared `@suite/workspace/bytes` (Hermes has no `crypto.subtle`), and a tiny PNG encoder for the sample wiki's example image |
| `shared/share.ts` | `shareRelease` copies one published release into a reader space, and `fetchSharedImage` fetches its images there. `shareSite` (create or reuse a space, invite, share, record), `syncReaders` (re-share after a publish), `readerSpaces`, `listSharedSites` (reader mode) and `forgetReaders` |
| `web/index.tsx`, `web/content.tsx`, `web/sites.css` | macOS and web screen. `content.tsx` renders page blocks as React elements. CSS is scoped under `.sites` |
| `ios/index.tsx` | React Native iPhone screen: reader first, plus a basic draft editor and publish |
| `tests/model.test.ts` | In-memory fixture and pure logic tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/share.test.ts` | Real SDK replica tests in Node with other people: reader spaces, re-publish, removal, reader mode |
| `tests/share.mjs` | Real SDK in Chromium with two unlinked profiles (two people): share, read only, re-publish, remove |
| `tests/browser.mjs`, `tests/harness/` | Real SDK in Chromium with two linked profiles. The harness mounts the web view directly, for a dev server that does not list Sites |

## Data model (schema version 1)

All names are built with `documentId('sites', kind, id)`. IDs are time plus random base36, because Hermes lacks `crypto.randomUUID`. Records are found with `listDocsByPrefix`. There is no index document, so concurrent page creation never conflicts.

**Draft (editable, merges)**

| Document | Collection | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `sites.site.<site>` | map `meta` | `v`, `title`, `created`, `home` (page ID) | LWW per key |
| | map `assets` | `<hash>` → attachment `{hash, size, name, mime}` | One key per image |
| | map `holders` | `<hash>:<address>` → int ms | One key per device and hash |
| | map `published` | `current` → release ID | LWW pointer. Only one key, so it always names one whole release |
| | map `readers` | `group:<id>` → int ms | Reader spaces the site is shared into. Personal space only, one key per space, so concurrent shares both survive |
| `sites.page.<site>.<page>` | map `meta` | `v`, `title`, `parent` (`''` = top), `order` (`orderBetween` key), `trashed`, `created` | LWW per key. A rename on one device and a move on another both survive |
| | text `body` | Page text | Character-level merge |

**Published (written once, never edited)**

| Document | Collection | Contents |
| --- | --- | --- |
| `sites.release.<site>.<release>` | map `manifest` | `json` → the whole manifest as one text value, `digest` → its SHA-256. The manifest holds the number, time, publisher, site title, home page, pages in reading order (`id`, `title`, resolved `parent`, `order`, `snap` hash) and images (`hash`, `size`, `mime`, `name`, `holders`) |
| `sites.snap.<site>.<sha256>` | map `page` | `json` → `{v, title, body}`. The document name is the SHA-256 of that JSON |

- **Consistency.** The manifest is one map value, so it replicates whole or not at all. Its digest and every snapshot's hash are checked on read, so a reader never shows a partial or altered page. Snapshots are content-addressed, so unchanged pages share them across releases.
- **Order of writes.** Publish writes snapshots, then the manifest, then the pointer, flushing each. A peer can still receive them in any order, and `shared/view.ts` handles every case.
- **Which release a reader sees.** The target is the release `published.current` names, or the newest held when the pointer has not arrived. It is shown only when its manifest, every snapshot and every image's bytes are on this device. Otherwise the reader keeps the newest complete release that is older than the target. Nothing half-arrived is ever shown.
- **Concurrent publishes.** Two devices that publish while apart both create complete releases, which can have the same number. After reconnecting, the LWW pointer picks one, so both devices show the same release. Both drafts' edits survive in the draft, and the next publish carries them.
- **Page tree.** A missing or trashed parent puts a page at the top level. A cycle from concurrent moves breaks at the smallest page ID. Siblings sort by (order key, ID). When neighbours share a key, a move renumbers the siblings.
- **Limits.** Up to 60 pages per site and 8,000 characters per page. These keep the manifest and every document far below the 32 KiB group snapshot limit. `data_doc_unsyncable` for a site document shows a banner.
- **Reads** check `hasDoc` first, because reading a missing name creates an empty local copy.
- **Removal.** Trash is a page flag, restorable from the tree's Trash list. Nothing calls `removeDoc`.
- **Reader spaces** hold the same `sites.*` names and layout, copied by `shareRelease`: snapshots, then the manifest, then a site record with `meta` (v, title, created, home) and `published.current` only. Pages, drafts, `assets`, `holders` and `readers` never leave the personal space. A reader writes nothing into the reader space, not even holder records.
- **Flushing.** Every operation flushes before returning. The body editor applies each change immediately, flushes 500 ms after the last change and on blur or unmount. The screens flush on unmount, and the iPhone screen does so when the app leaves `active`.
- **No personal space.** The web screen offers **Create workspace**, with the warning that two spaces cannot merge. The iPhone screen asks the user to link from Devices.

## Safe rendering

Page text is never treated as HTML. `markup.ts` parses it into blocks (heading, paragraph, list, image, divider) and inlines (text, bold, link). The web renderer (`web/content.tsx`) and the iPhone renderer (`ios/index.tsx`) build ordinary React or React Native elements and pass text as children, so `<script>` or `<img onerror>` appears as literal text. There is no `dangerouslySetInnerHTML`, no WebView and no HTML string.

- **Links** accept only `page:<id>`, `https:`/`http:` with a host, and `mailto:`. Control characters, whitespace, quotes, `javascript:`, `data:`, `file:` and relative paths are refused and shown as struck-through text. External links on the web use `target="_blank" rel="noopener noreferrer nofollow"`. On the iPhone they open with `Linking.openURL` only after the same check.
- **Images** are PNG, JPEG, GIF or WebP only. SVG is refused because it can carry script. The web screen shows bytes through a typed `blob:` URL and revokes it on unmount. The iPhone shows a `data:` URI.
- **Records from other devices** are parsed defensively: names are stripped of control characters, IDs and hashes are pattern-checked, and malformed manifests are ignored.

## Images and Drive/Photos assets

Image bytes live in the shared content-hash cache (`workspace.files`), the same cache Drive and Photos use, so bytes either app fetched are already local for Sites. Sites never writes `drive.*` or `photos.*` documents. It copies only the reference into its own `sites.site.<site>` record.

- **Choose from Drive/Photos** (web, Mac and iPhone page editors) calls `pickAsset(w, { accept: IMAGE_MIMES, title: 'Insert an image' })` from `@suite/workspace/pick`. The shell opens its picker over Sites, the page editor stays open underneath, and the chosen asset is added to the site and inserted as `![name](asset:<hash>)` (at the cursor on the web, at the end of the page on the iPhone).
- **Other sources.** An image file imported in Sites (web), an `asset.selected` event received while Sites is open (validated for hash, size, MIME type and holder), or the **Example record**, a generated PNG labelled as an example. The sample wiki uses the same generated image.
- **Fetching.** Images of the release readers should see, and images the draft shows, are fetched automatically from a nearby linked holder. Holders come from the site's `holders` map and each manifest's image `holders`. A refusal moves on to the next holder. **Retry** or **Fetch now** also queues a request for a holder that is away. Requests time out after 60 s, or 180 s above 1 MiB, and late bytes are still accepted. When bytes arrive, verified by hash, the device records itself as a holder, so a phone can later serve the image while the Mac is away.
- **States** (`shared/assets.ts`): `local`, `peer`, `transferring` (`waiting` when the holder is away), and `unavailable` with `no_holder`, `holder_away`, `declined`, `timeout`, `peer_gone` or `rejected`.
- **Availability without reading bytes.** The tracker probes the cache with `workspace.files.has(hash)`. Bytes are read only to display an image.
- **Withdrawing a stale holder record.** When a site opens, each image this device is recorded as holding is checked with `files.has`. If the bytes are gone (cache cleared, or evicted by Drive's retention rule), this device's `holders` entry is deleted, so peers stop asking it first and Publish reports that no linked device holds the image. A read that finds bytes missing withdraws at once. When the bytes come back, the device claims the image again. Manifest holder lists are immutable, so a published release can still name the device, and a refusal moves on to the next holder.
- **In a reader space** the holders asked are the manifest's holders who are current members of the space, through `fetchSharedImage`. Members are reread when a device comes into range and before each fetch, so a removed member is not asked.

## Dependencies and permissions

No extra packages. The screens use `react`, `react-native`, `lucide-react` (web) and `lucide-react-native` with `react-native-svg` (iPhone), plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. Sharing embeds Contacts' `ContactPicker` and reads names with `listContactChoices` from `apps/contacts/shared/export.ts`, read only. The tests use `react-dom/server` and `playwright`. No permissions are needed: web image import uses a file input, and the iPhone screen reads and writes no files.

## Known limitations

- Each of a reader's devices must be invited separately: a reader's linked iPhone does not see a site shared with their Mac, because the grant is per device address.
- Only the device that created a reader space can invite into or remove from it, and only member devices re-share. A publish from another of the publisher's devices reaches readers when Sites is next open on the member device.
- There is no way to delete a reader space or revoke what readers already hold, since the SDK keeps documents on removed members. **Stop updating** only stops later copies. Membership is checked on every image request.
- Every release copied into a reader space counts against that space's document budget, and every publish adds a release document plus one snapshot per changed page. There is no pruning of old releases or snapshots, and no site deletion.
- The iPhone editor is basic: images come only from the Drive/Photos picker, and there are no tree moves, trash, home page choice or site rename.
- No release history screen. `restoreRelease` in `shared/store.ts` can point readers at an earlier release, but no button uses it.
- A concurrent remote edit replaces the web text area's value and can move the caret to the end. Docs has fuller selection handling that could be adopted.
- A cleared cache withdraws the device's holder record when Sites next opens the site, not when the cache is cleared.
- External links need a network to open. Offline they fail to load.

## Tests

```sh
npx tsx --test apps/sites/tests/*.test.ts
node apps/sites/tests/browser.mjs             # needs npm run dev
node apps/sites/tests/share.mjs               # needs npm run dev; two fresh unlinked profiles per run
npm run typecheck
```

**In-memory fixture and pure logic** (`tests/model.test.ts`): SHA-256 against Node (including emoji and lone surrogates), markup parsing and refused link targets, the web renderer escaping `<script>` and `<img onerror>`, tree ordering and cycle breaking, the sample wiki, publish freezing snapshots and reusing unchanged ones, tampered manifests and snapshots rejected, publishing refused for an image nobody holds, `asset.selected` validation, page moves and trash, the reader keeping the previous complete release, editor rebase cases, and `files.has` availability with holder-record withdrawal after eviction.

**Real SDK in Node** (`tests/sync.test.ts`, two linked replicas with real attachment transfers):

- The Mac publishes the sample wiki. The phone receives it and fetches the 86.6 KB image by itself with a matching SHA-256. With the Mac offline, the phone reads the home page, follows links both ways and shows the image. A durable restart of the phone with the Mac still away shows the same complete release.
- A Mac draft edit reaches the phone as a draft only. When the Mac publishes v2 with a new image, the phone keeps showing v1 until the image arrives, then shows v2.
- Both devices publish a v2 offline. After reconnecting, both show the same release, and both edits are in the merged draft and the next publish.
- An image from the shared cache, held only by the offline phone, shows as missing on the Mac and arrives after reconnect and retry. Neither device writes any non-`sites.*` document.

**Sharing with people** (`tests/share.test.ts`, separate personal spaces):

- Sharing is refused before publishing and for bad or own addresses. Bob reads v1 with its image in reader mode. Alice publishes v2 with a new image, and Bob shows it, byte-identical.
- A publish from Alice's phone, which is not in the reader space, reaches Bob when her Mac re-shares.
- Alice removes Bob and publishes v2. Carol, still a member, shows v2. Bob keeps v1, and his request for the new image is refused.
- Reader mode writes nothing into the reader space, and an uninvited person is declined.

**Browser:** `tests/browser.mjs` (two linked profiles) publishes the sample wiki on A, shows it on B with the image arriving and a matching SHA-256, follows a link, shows a typed `<script>` as literal text in the preview, and keeps everything after a reload. `tests/share.mjs` (two unlinked profiles) shares from A by typed address, opens the site read-only on B with the image, shows A's v2 on B without any action, and keeps B on v2 with the "no longer in this reader space" banner after A removes B. Neither run had page errors.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** the sample wiki created on the phone appeared on the Mac. Version 1, published on the Mac, showed in the phone's reader. A page title edited on the phone reached the Mac, and version 2, published on the phone, was current on the Mac.
- **Found and fixed:** Android's Back hides the keyboard without blurring the field, so the title (saved on blur) was lost. The mobile shell now blurs the focused field when the keyboard hides.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the site selector and sample wiki.

The app suite passed 26 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on a MacBook and a physical iPhone with the router's internet uplink cut.
- [ ] Run Share, reader mode and Remove between two people's Macs and iPhones over Wi-Fi.
- [ ] Share by choosing a person from Contacts in the browser.
- [ ] Fetch a site image over 1 MiB between real devices over a direct session.
