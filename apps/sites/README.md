# Offline Sites

Build a small wiki or site as a tree of pages with headings, lists, links between pages, external links and images. Edit drafts on any linked device, preview them locally, then **Publish** a versioned, immutable release. Readers on linked devices browse the published version, including its images, after the publishing device goes away. Drafts and releases are separate: editing a draft never changes what readers see until the next publish. **Share** gives other people (not your devices) the published versions, read only, through a reader space; each later publish reaches them by itself.

**First demo.** A wiki published on the Mac can be opened and navigated on the phone after the Mac disconnects, including an image and a link to another page. This passes against the real SDK engine in Node (two replicas named `mac` and `phone`, including a durable restart of the phone with the Mac away). It also passes in Chromium with two linked browser profiles. It has **not** been run on the native Mac app, a simulator or a physical iPhone (see [Test results](#test-results)).

## Layout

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
| `shared/share.ts` | `shareRelease` copies one published release into a reader space (a group space with other people), and `fetchSharedImage` fetches its images there. `shareSite` (create or reuse a space, invite, share, record), `syncReaders` (re-share after a publish), `readerSpaces`, `listSharedSites` (reader mode) and `forgetReaders` |
| `web/index.tsx`, `web/content.tsx`, `web/sites.css` | macOS and web screen. `content.tsx` renders page blocks as React elements. CSS is scoped under `.sites` |
| `ios/index.tsx` | React Native iPhone screen: reader first, plus a basic draft editor and publish |
| `tests/model.test.ts` | In-memory fixture and pure logic tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/share.test.ts` | Real SDK replica tests in Node with other people: reader spaces, re-publish, removal, reader mode |
| `tests/share.mjs` | Real SDK in Chromium with two unlinked profiles (two people): share, read only, re-publish, remove |
| `tests/browser.mjs`, `tests/harness/` | Real SDK in Chromium with two profiles. The harness mounts the web view while the running dev server does not list Sites yet |

## Run

```sh
npx tsx --test apps/sites/tests/*.test.ts     # from the project root
npm run typecheck
node apps/sites/tests/browser.mjs             # needs the shared dev server already running
node apps/sites/tests/share.mjs               # same; two fresh unlinked profiles per run
```

Manual browser check: open `http://localhost:5173/?profile=sites-a` and `?profile=sites-b`, link them from **Devices**, then open **Sites** in both. On A choose **Sample wiki**, then **Publish**. On B pick the site and choose **Published**. The image arrives by itself, and the page links navigate.

Sharing with another person: open two profiles that are **not** linked, for example `?profile=alice` and `?profile=bob`, and choose **Create workspace on this device** in Sites on each. On Bob copy **Your address**. On Alice publish a site, choose **Share**, paste the address and choose **Share** (both tabs stay open; tabs on one origin reach each other over BroadcastChannel). Bob's site menu then lists it under **Shared with me (read only)**.

The shell now lists Sites. `tests/harness/` (the same screen and runtime at `/@fs/<repo>/apps/sites/tests/harness/index.html?profile=…`) is kept for a server that predates the module. The Mac app picks changes up on the next `npm run mac:ui`. The iPhone picks them up on the next `npm run ios:registry` and iOS build.

## Using it

- **Draft** (web): a page tree (add page or subpage, move up or down, indent or outdent, set as home, trash and restore), a title, a text area with **Heading**, **List**, **Link to page…** and **Image** helpers, and a live preview using the same renderer as readers. **Images** lists the site's images, assets selected in Drive or Photos while Sites is open, and a labelled example record.
- **Publish** is enabled when the draft differs from the current release and has no problems. Problems include an image that no linked device holds or that is not in the site's assets, an over-long page, or no pages. Warnings cover links to unpublished pages and refused link targets.
- **Published** (web and iPhone): the release's page tree and pages. While a newer release is still arriving, a banner says what is missing, for example "Version 3 is arriving: 1 image to go (Missing: device 4f2a… is away). Showing version 2." with **Fetch now**. Images show **On this device**, **Receiving from …**, **Waiting for …**, or a plain-language **Missing: …** reason with **Retry**.
- **iPhone** opens a site in **Read** mode. **Edit** offers page selection, title, body text, adding links to other pages, and **Publish**. **Share** opens the same sharing screen as on the web.
- **Share** (web bar and iPhone site screen) shares published versions with another person. Choose a reader space (this site's existing ones, a reader space made for another of your sites, or **New reader space…**, named "<title> readers"), type the person's device address or **Choose from Contacts** (Contacts' `ContactPicker` with `requireAddress`, read only), and **Share**. It calls `shareSite`: create the space if needed, `invite` the address (their device must be in reach, up to 20 s), `shareRelease` the current release and record the space on the site. Your own address and linked devices are refused. **Shared with** lists each reader space with its members, named from Contacts cards where an address is on one, each with **Remove** (`removeMember`), and **Stop updating** (later publishes are no longer copied there). A space this device is not in reads "Managed by the device that created this space". Share is refused until the site is published.
- **Re-sharing.** `SiteModel.publish` re-shares into every reader space of the site this device is in (`syncReaders`), so readers' pointers move with each publish. A publish from another linked device (say the iPhone, which is not in the Mac's reader space) is copied by the member device when Sites is open there: `useReaderSync` runs `syncReaders` when Sites opens and when a site record or release arrives.
- **Shared with me** (reader mode). Group spaces from `workspace.spaces()` that hold a published site that is not one of your own. On web they are an option group in the site menu (opened by default when you have no sites of your own); on iPhone a list under the address line. Such a site opens read only: a **Read only** badge, "Shared with you by … in "…"", the published reader and nothing else. There is no Draft tab, editor, Publish or Share, and `SiteModel` refuses writes (`readOnly`). Spaces this device was removed from stay listed with "You are no longer in this reader space", showing the last version received.
- **Your address** (web head, iPhone list) shows this device's address with **Copy**, to give to someone who wants to share a site with you.

Page text format (`shared/markup.ts`):

```text
# Heading    ## Smaller    ### Smallest
A paragraph with **bold**, a [page link](page:<pageId>) and an [external link](https://example.org).
- A list item
![Caption](asset:<sha256>)        an image, on a line of its own
---                               a divider
```

## Document schema (version 1)

All names are built with `documentId('sites', kind, id)`. IDs are time plus random base36, because Hermes lacks `crypto.randomUUID`. Records are found with `listDocsByPrefix`. There is no index document, so concurrent page creation never conflicts.

**Draft (editable, merges)**

| Document | Collection | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `sites.site.<site>` | map `meta` | `v`, `title`, `created`, `home` (page ID) | LWW per key |
| | map `assets` | `<hash>` → attachment `{hash, size, name, mime}` | One key per image |
| | map `holders` | `<hash>:<address>` → int ms | One key per device and hash |
| | map `published` | `current` → release ID | LWW pointer. Only one key, so it always names one whole release |
| | map `readers` | `group:<id>` → int ms | Reader spaces the site is shared into. Personal space only, one key per space, so concurrent shares both survive. Added in this version 1 layout; older readers ignore it |
| `sites.page.<site>.<page>` | map `meta` | `v`, `title`, `parent` (`''` = top), `order` (`orderBetween` key), `trashed`, `created` | LWW per key. A rename on one device and a move on another both survive |
| | text `body` | Page text | Character-level merge |

**Published (written once, never edited)**

| Document | Collection | Contents |
| --- | --- | --- |
| `sites.release.<site>.<release>` | map `manifest` | `json` → the whole manifest as one text value, `digest` → its SHA-256. The manifest holds the number, time, publisher, site title, home page, pages in reading order (`id`, `title`, resolved `parent`, `order`, `snap` hash) and images (`hash`, `size`, `mime`, `name`, `holders`) |
| `sites.snap.<site>.<sha256>` | map `page` | `json` → `{v, title, body}`. The document name is the SHA-256 of that JSON |

- **Consistency.** The manifest is one map value, so it replicates whole or not at all. Its digest and every snapshot's hash are checked on read, so a reader never shows a partial or altered page. Snapshots are content-addressed, so unchanged pages share them across releases (tested: the second publish after one edit adds exactly one snapshot).
- **Order of writes.** Publish writes snapshots, then the manifest, then the pointer, flushing each. A peer can still receive them in any order. `shared/view.ts` handles every case.
- **Which release a reader sees.** The target is the release `published.current` names, or the newest held when the pointer has not arrived. It is shown only when its manifest, every snapshot and every image's bytes are on this device. Otherwise the reader keeps the newest complete release that is older than the target. Nothing half-arrived is ever shown.
- **Concurrent publishes.** Two devices that publish while apart both create complete releases, which can have the same number. After reconnecting, the LWW pointer picks one, so both devices show the same release (tested). Both drafts' edits survive in the draft, and the next publish carries them.
- **Page tree.** A missing or trashed parent puts a page at the top level. A cycle from concurrent moves breaks at the smallest page ID. Siblings sort by (order key, ID). When neighbours share a key, a move renumbers the siblings.
- **Limits.** Up to 60 pages per site and 8,000 characters per page. These keep the manifest and every document far below the 32 KiB group snapshot limit. `data_doc_unsyncable` for a site document shows a banner.
- **Reads** check `hasDoc` first, because reading a missing name creates an empty local copy.
- **Removal.** Trash is a page flag, restorable from the tree's Trash list. Nothing calls `removeDoc` yet.
- **Reader spaces** hold the same `sites.*` names and layout, copied by `shareRelease`: snapshots, then the manifest, then a site record with `meta` (v, title, created, home) and `published.current` only. Pages, drafts, `assets`, `holders` and `readers` never leave the personal space. A reader's `SiteModel` writes nothing there (tested: no new documents, no holder records).
- **Flushing.** Every operation flushes before returning. The body editor applies each change immediately, flushes 500 ms after the last change and on blur or unmount. The screens `flushAll` on unmount, and the iPhone screen does so when the app leaves `active`.
- **No personal space.** The web screen explains this and offers **Create workspace** with the warning that two spaces cannot merge. The iPhone screen asks the user to link from Devices.

## Safe rendering

Page text is never treated as HTML. `markup.ts` parses it into blocks (heading, paragraph, list, image, divider) and inlines (text, bold, link). The web renderer (`web/content.tsx`) and the iPhone renderer (`ios/index.tsx`) build ordinary React or React Native elements and pass text as children, so `<script>` or `<img onerror>` appears as literal text. There is no `dangerouslySetInnerHTML`, no WebView and no HTML string.

- **Links** accept only `page:<id>`, `https:`/`http:` with a host, and `mailto:`. Control characters, whitespace, quotes, `javascript:`, `data:`, `file:` and relative paths are refused and shown as struck-through text. External links on web use `target="_blank" rel="noopener noreferrer nofollow"`. On iPhone they open with `Linking.openURL` only after the same check.
- **Images** are PNG, JPEG, GIF or WebP only. SVG is refused because it can carry script. The web screen shows bytes through a typed `blob:` URL in `<img>` and revokes it on unmount. The iPhone shows a `data:` URI.
- **Records from other devices** are parsed defensively: names are stripped of control characters, IDs and hashes are pattern-checked, and malformed manifests are ignored.

Tests cover this in Node (`renderToStaticMarkup` of hostile text) and in Chromium (a typed `<script>` shows as text in the preview).

## Images and Drive/Photos assets

Image bytes live in the shared content-hash cache (`workspace.files`), the same cache Drive and Photos use, so bytes either app fetched are already local for Sites. Sites never writes `drive.*` or `photos.*` documents. It copies only the reference into its own `sites.site.<site>` record.

- **Choose from Drive/Photos** (web, Mac and iPhone page editors). Calls `pickAsset(w, { accept: IMAGE_MIMES, title: 'Insert an image' })` from `@suite/workspace/pick`. The shell opens its picker over Sites, the page editor stays open underneath, and the chosen asset goes through `SiteModel.addAsset` and is inserted as `![name](asset:<hash>)` (at the cursor on web, at the end of the page on iPhone).
- **Sources.** An image file imported in Sites (web), an `asset.selected` contract event received while Sites is open (`useAssetInbox` → `SiteModel.addAsset`, which validates hash, size, MIME type and holder), or the **Example record**. That record is a generated PNG, labelled as standing in for a Drive or Photos image, so previews and the publish flow work before both ends of the integration exist. The sample wiki uses the same generated image.
- **Fetching.** Images of the release readers should see, and images the draft shows, are fetched automatically from a nearby linked holder. Holders come from the site's `holders` map and each manifest's image `holders`. A refusal moves on to the next holder. Explicit **Retry** or **Fetch now** also queues for a holder that is away. Requests time out after 60 s, or 180 s above 1 MiB. Late bytes are still accepted. When bytes arrive (`asset_saved`, verified by hash in the shared file service), the device records itself as a holder, so a phone can later serve the image while the Mac is away.
- **States** (`shared/assets.ts`): `local`, `peer`, `transferring` (`waiting` when the holder is away), and `unavailable` with `no_holder`, `holder_away`, `declined`, `timeout`, `peer_gone` or `rejected`.
- **Availability without reading bytes.** The tracker probes the cache with `workspace.files.has(hash)`; bytes are read only to display an image (tested: opening a site reads no bytes).
- **Withdrawing a stale holder record.** When a site opens, each image this device is recorded as holding is checked with `files.has`. If the bytes are gone (cache cleared, or evicted by Drive's retention), this device's `holders` entry is deleted, so peers stop asking it first and Publish reports that no linked device holds the image. A read that finds bytes missing withdraws at once. When the bytes come back, the device claims the image again. Manifest holder lists are immutable, so a published release can still name the device; a refusal moves on to the next holder.
- **In a reader space** the holders asked are the manifest's holders who are current members of the space, through `fetchSharedImage` (`files.requestShared` in that space). Members are reread when a device comes into range and before each fetch, so a removed member is not asked. Bytes saved for a reader space are recorded in the device's one cache (`asset_saved` names the personal space) and count as local in both spaces.

## Dependencies and permissions

No new packages. The screens use what the clients already install: `react`, `react-native`, `lucide-react` (web) and `lucide-react-native` with `react-native-svg` (iPhone). The workspace packages used are `@suite/workspace` (including `@suite/workspace/files` for base64 on iPhone), `@suite/ui` and `@suite/contracts`. Sharing embeds Contacts' `ContactPicker` (`apps/contacts/web` and `apps/contacts/ios`) and reads names with `listContactChoices` from `apps/contacts/shared/export.ts`, read only, as Chat, Mail and Meet do. The tests use `react-dom/server` and `playwright`, both already present. No new permissions: web image import uses a file input, and the iPhone screen reads and writes no files.

## Integration needs

No shared contract change is required for the first demo. These requests are for the integration session and package owners:

1. **List the module.** Restart the dev server, or make Vite watch `apps/*/web/index.tsx` for added files. Then run `npm run mac:ui` and `npm run ios:registry` with an iOS build.
2. **A separate shared space for other readers** (from the brief). The `Workspace` service only exposes the personal space. Its file service answers only linked devices in that space or their direct sessions. Publishing to people outside the user's own devices needs (a) an API to create a group or space and invite a peer, (b) passing that space to `data` calls (already explicit), and (c) a file-serving policy for that space. Releases are self-contained (manifest, snapshots and image references), so `publish` can later copy one release into a reader space without exposing drafts.
   **Partly done** (integration session B). The workspace now has (a) `createSpace`, `invite`, `members`, `removeMember` and `spaces`, and (c) `files.share(space, hash)` with `files.requestShared(holder, hash, size, space)`, which serve a group space's current members only. `shared/share.ts` adds `shareRelease(workspace, personalSpace, readerSpace, site, release)`. It copies the snapshots, then the manifest, then a site record with `meta` (title, created, home) and `published.current`, and grants each image to the space. Drafts, pages, `assets` and `holders` stay private. `fetchSharedImage(workspace, readerSpace, image)` asks a member holder. `tests/share.test.ts` checks this on real replicas with two people: Bob reads the release, sees no draft pages, gets the image and `resolveView` shows it; Carol, not invited, is declined. **Done** (Sites session, 2026-12-18): **Share** on web and iPhone (`shareSite`: create or pick a reader space, invite a typed or Contacts-picked address, `shareRelease`, record it in the site's `readers` map), members with **Remove**, automatic re-sharing after each publish (`syncReaders` from `SiteModel.publish` and `useReaderSync`), **Shared with me** reader mode (`listSharedSites`, read-only `SiteModel`), and the asset tracker asking members through `fetchSharedImage` in a reader space. See [Using it](#using-it) and [Test results](#test-results).
3. ~~**Asset picking across apps.**~~ **Done** (integration session C): `asset.pick` answered by `asset.picked` with the same `requestId` (a separate type, so `useAssetInbox` does not also list a picked image), through `pickAsset` and the shell's picker. Drive and Photos own their records and expose read-only `export.ts` files. Verified in Chromium with `tests/picker.mjs` against the dev server: Logo.png from Drive was inserted into a new site's page text. The iPhone button is type-checked only.
4. **File API wishes** (same as Photos): `files.has(hash)` without reading the bytes, and eviction, so "keep on this device" and holder records can be maintained cheaply. **Done** (integration session B): `workspace.files.has(hash)` checks the cache without reading the bytes and `workspace.files.evict(hash)` drops them from this device only, on web (OPFS), iPhone (react-native-fs), Mac (`engine.py` RPC with the same key check as read and write), the replicas and the fixture. **Adopted** (Sites session): the tracker probes with `has`, and a device withdraws its own holder records when `has` shows the bytes are gone. Sites never evicts by itself; Drive's retention decides that across apps.
5. **Interest patterns.** If the workspace adopts `setInterest`, Sites needs `sites.site.*`, `sites.page.*`, `sites.release.*` and `sites.snap.*`. A reader-only device could subscribe to just `sites.site.`, `sites.release.` and `sites.snap.`.
6. **Document budget.** Each publish adds one release document plus one snapshot per changed page. A long-lived site approaching the SDK's per-space name budget needs pruning of old releases. This needs care so no device loses the release it is showing.

## Test results

Run on 2026-12-18 on macOS (Apple Silicon), Node 24.18.1, suite commit `811f130` plus uncommitted work from parallel sessions, SDK checkout `11afca84`.

**Sharing with people, reader mode and `files.has`** (Sites session, later the same day, suite commit `0fe4a8b` plus uncommitted work from parallel sessions, same SDK checkout). The whole folder passes **26/26** on three consecutive runs (`npx tsx --test apps/sites/tests/*.test.ts`).
- **Real SDK replicas** (`tests/share.test.ts`, `createReplicas` with `link: false`, so the people are separate personal spaces): **5/5 pass**.
  - Share, then re-publish: Alice cannot share before publishing, and a malformed address or her own is refused. `shareSite` creates "Field station readers", invites Bob and records the space; sharing again changes nothing. Alice's own site is not "shared with me" on her device. Bob lists the site with `listSharedSites`, opens a read-only `SiteModel` over the reader space and gets v1 with its image. Alice adds a new image and publishes v2 through `SiteModel.publish`: the reader pointer moves in the same call, the new hash is granted to the space, and Bob shows v2 with the new image, byte-identical (SHA-256).
  - Publish from a linked device: Alice's phone publishes v2. It is not in the reader space, so its `syncReaders` moves nothing. The Mac's `syncReaders` (what `useReaderSync` runs) moves the pointer, and Bob gets v2.
  - Remove a member: Bob and Carol read v1. Bob cannot remove Carol. Alice removes Bob and publishes v2 with a new image. Carol shows v2. Bob keeps and shows v1, is listed with `member: false`, and his request for the new image is refused in the space and over a direct session.
  - Reader mode is read only: no draft, `dirty` false, empty tree and checks, no `readers` or `assets` in the reader space. `publish` and `addImage` reject. After Bob fetched the image, the reader space holds no holder record and Bob created no documents there; the space converges with Alice.
  - The original single-release test still passes.
- **In-memory fixture** (`tests/model.test.ts`): **17/17 pass**, one new. Opening a site decides the image is local with `files.has` and reads no bytes. After `files.evict`, the next open withdraws this device's holder record and Publish reports the missing holder. When the bytes are back, the device claims the image again; when a read then finds them gone, the record is withdrawn at once.
- **Browser, web client** (`tests/share.mjs`: headless Chromium against the running shared dev server, Sites listed in the shell, two fresh **unlinked** profiles per run as two people over the BroadcastChannel tab transport): **pass, 2 of 2 runs**. A publishes the sample wiki and shares it from the Share panel by typing B's address (copied from B's "Your address"). A's panel lists B. B finds it under "Shared with me", opens it with the Read only badge and no Draft, Publish or editor, and the image arrives from A. A edits and publishes v2, and B shows it without doing anything. A removes B and publishes v3, and B stays on v2 with the "no longer in this reader space" banner. No page errors. Screens were checked by screenshot. `tests/browser.mjs` (linked devices) still passes.
- **Not run:** the Contacts picker path in the browser (the address was typed; the picker is the one Chat, Mail and Meet embed), the iPhone share and reader screens (type-checked only), the Mac app, Bonjour and WebRTC, physical devices.
- **Typecheck:** `npm run typecheck` exits 0. The test files were checked with a temporary config outside the repository, with no errors.

**Reader space** (integration session B, later the same day, real SDK replicas with two people and a third who is not invited): **1/1 pass** in `tests/share.test.ts`, and the whole folder passes **21/21** with `shared/sha256.ts` now re-exporting `@suite/workspace/bytes`. The release opens for Bob from the reader space with its image fetched from Alice's device. Carol is declined.

**In-memory fixture and pure logic** (`createTestWorkspace`: one device, no networking, merging or persistence): **16/16 pass** in `tests/model.test.ts`.
- SHA-256 matches Node crypto, including emoji and lone surrogates.
- Markup parsing. Unsafe link targets are refused.
- The web renderer escapes `<script>`/`<img onerror>` and emits no unsafe `href`.
- Tree ordering, deterministic cycle breaking, move plans and renumbering on tied keys.
- The sample banner is a valid PNG under 1 MiB.
- The sample site has 4 pages, links and a stored image. Only `sites.*` documents are written.
- Publish freezes snapshots. Draft edits do not change them. Republishing reuses unchanged snapshots.
- Tampered manifests and snapshots are rejected.
- Publishing is refused for an image no linked device holds or one missing from the site's assets.
- `asset.selected` validation (SVG, bad hash and oversize refused, name cleaned).
- Page add, move, indent, outdent, trash and restore.
- The reader view keeps the previous complete release when an image or snapshot is missing, or when the pointer arrives first.
- Editor rebase cases. The body editor writes through, flushes, refuses an over-long page and picks up another writer's change.
- `SiteModel` publish and dirty state.

**Real SDK in Node** (`createReplicas`: the engine's WebAssembly build behind real `Workspace`s, two replicas `mac` and `phone` linked over in-memory links, real attachment transfers): **4/4 pass** in `tests/sync.test.ts`, on three consecutive runs of both files (20/20 each time).
- **First demo.** The Mac creates the sample wiki and publishes it. The phone receives the release and fetches the 86.6 KB image by itself. The bytes equal the generated PNG and their SHA-256 matches. The phone records itself as a holder, and the documents converge. The Mac goes offline. The phone then reads the home page, follows a link to "Getting started" and a link back, and shows the image as local. A **durable restart of the phone with the Mac still away** shows the same release, complete, with the image readable.
- **Draft vs published, and retaining the previous version.** A Mac draft edit reaches the phone as a draft only. The published page is unchanged and the phone marks the draft dirty. The Mac publishes v2 with a new image. The phone holds the v2 manifest but not its bytes, so it keeps showing v1 and lists the missing image. With the Mac offline, the fetch shows waiting or missing and v1 stays. After reconnect, the image is received and matches byte for byte, then v2 shows, including the earlier draft line.
- **Concurrent offline publishes.** Both devices edit different pages offline and each publishes a v2. After reconnect, the documents converge and both show the same release with identical verified snapshots. Both edits are in the merged draft, and the next publish (v3) shows both on the Mac.
- **Drive/Photos asset contract.** The phone stores an image in the shared cache (standing in for Photos). The Mac's Sites adds its `asset.selected` record naming the phone as holder while the phone is offline. It shows "Missing", then after reconnect and retry receives the bytes and verifies the SHA-256. The published release lists both devices as holders, and the phone shows it at once. Neither device has any non-`sites.*` document.

**Browser, web client** (`tests/browser.mjs`: headless Chromium via Playwright against the already-running shared dev server, durable profiles `sites-a`/`sites-b` linked through the shell's Devices panel over the BroadcastChannel tab transport, Sites mounted through `tests/harness/` because the running shell does not list it yet): **pass, 3 of 3 runs**.
- A creates the sample wiki, previews it with the image, and publishes version 1.
- B opens the published version. The image arrives by itself, and its SHA-256 equals A's.
- B follows the "Getting started" link in the content.
- A types a draft line containing `<script>…</script>`. B sees it in the draft preview as literal text with no `<script>` element, while B's published page is unchanged.
- After B reloads, the published site and image render from B's own storage.
- There were no page errors.

Screens were also checked by screenshot (draft editor with preview, published reader). Tabs on one origin cannot be separated, so the network break is covered only by the Node replicas.

**Not run:** the native Mac app, the iPhone simulator, a physical iPhone (no device was available to this session), React Native rendering of `ios/index.tsx` (type-checked only), `data:` URI image display on iOS, Bonjour and WebRTC Direct transports, and anything with the router uplink cut.

**Typecheck:** `npm run typecheck` exits 0 for the whole project, including other sessions' in-progress files at the time of the run, with zero errors in `apps/sites`. The test files sit outside the root `tsconfig` include list, as for other apps. They were also checked with a temporary config outside the repository, with no errors.

## Remaining gaps

- [ ] Integration: list the module, then run the first demo on a MacBook and physical iPhone with the uplink cut. Record results here.
- [ ] Sharing on devices: run Share, reader mode and remove between two people's Macs and iPhones over Wi-Fi. The invite needs both devices in reach and a secure session; only the browser tab transport and the replicas were tested.
- [ ] Each of a reader's devices must be invited separately: a reader's linked iPhone does not see a site shared with their Mac, and the grant is per device address. A future step could let a reader's member device serve its linked devices.
- [ ] Only the device that created a reader space can invite into or remove from it, and only member devices re-share. A publish from another of the publisher's devices reaches readers when Sites is next open on the member device.
- [ ] No way to delete a reader space or revoke what readers already hold (the SDK keeps documents on removed members). **Stop updating** only stops later copies. Image grants to the space remain; membership is checked on every request.
- [ ] Re-sharing adds every release to the reader space, which counts against the per-space document budget (Integration need 6 applies there too).
- [ ] The iPhone editor is basic: no image insertion (it needs a picker dependency), tree moves, trash, home page or site rename.
- [ ] No release history screen. `restoreRelease` in `shared/store.ts` can point readers at an earlier release, but no button uses it. There is no site deletion and no pruning of old releases or snapshots.
- [ ] The web text area keeps the caret through local typing. A concurrent remote edit replaces the value and can move the caret to the end. Docs has fuller selection handling that could be adopted.
- [ ] A cleared cache withdraws the device's holder record when Sites next opens the site, not when the cache is cleared. Published manifests still name the device; peers get a refusal and move on.
- [ ] External links need a network to open. Offline they are shown as normal links that fail to load.
- [ ] Large images (over 1 MiB) use the shared service's direct-session path. This is exercised by Photos' replicas, but not by Sites tests or between real devices.
