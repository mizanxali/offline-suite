# Offline Sites

Build a small wiki or site as a tree of pages with headings, lists, links between pages, external links and images. Edit drafts on any linked device, preview them locally, then **Publish** a versioned, immutable release. Readers on linked devices browse the published version, including its images, after the publishing device goes away. Drafts and releases are separate: editing a draft never changes what readers see until the next publish.

**First demo.** A wiki published on the Mac can be opened and navigated on the phone after the Mac disconnects, including an image and a link to another page. This passes against the real SDK engine in Node (two replicas named `mac` and `phone`, including a durable restart of the phone with the Mac away). It also passes in Chromium with two linked browser profiles. It has **not** been run on the native Mac app, a simulator or a physical iPhone (see [Test results](#test-results)).

## Layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, IDs, limits, parsing and validation of sites, pages, manifests and snapshots, and `asset.selected` validation |
| `shared/markup.ts` | The page text format, parsed into structured blocks. Link target allow-list |
| `shared/tree.ts` | Page tree: sibling order, deterministic cycle breaking, up/down/indent/outdent plans |
| `shared/store.ts` | Portable operations: sites, pages, moves, trash, images, Drive/Photos assets, draft checks, publish |
| `shared/view.ts` | Pure rule for which release a reader sees (the target, or the previous complete one) |
| `shared/assets.ts` | Image availability states and the transfer tracker over `workspace.files` |
| `shared/site.ts` | `SiteModel` controller for one open site: draft, releases, snapshots, automatic image fetches. No React, DOM or React Native imports |
| `shared/editor.ts` | `BodyEditor`: writes each change to the collaborative text, rebases over concurrent edits, flushes on a throttle and on close |
| `shared/hooks.ts` | React hooks for both screens (`useSites`, `useSite`, `useBody`, `useAssetInbox`, `useImageSource`), connection label |
| `shared/sha256.ts`, `shared/png.ts` | SHA-256 of text, re-exported from the shared `@suite/workspace/bytes` (Hermes has no `crypto.subtle`), and a tiny PNG encoder for the sample wiki's example image |
| `shared/share.ts` | `shareRelease` copies one published release into a reader space (a group space with other people), and `fetchSharedImage` fetches its images there |
| `web/index.tsx`, `web/content.tsx`, `web/sites.css` | macOS and web screen. `content.tsx` renders page blocks as React elements. CSS is scoped under `.sites` |
| `ios/index.tsx` | React Native iPhone screen: reader first, plus a basic draft editor and publish |
| `tests/model.test.ts` | In-memory fixture and pure logic tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/browser.mjs`, `tests/harness/` | Real SDK in Chromium with two profiles. The harness mounts the web view while the running dev server does not list Sites yet |

## Run

```sh
npx tsx --test apps/sites/tests/*.test.ts     # from the project root
npm run typecheck
node apps/sites/tests/browser.mjs             # needs the shared dev server already running
```

Manual browser check: open `http://localhost:5173/?profile=sites-a` and `?profile=sites-b`, link them from **Devices**, then open **Sites** in both. On A choose **Sample wiki**, then **Publish**. On B pick the site and choose **Published**. The image arrives by itself, and the page links navigate.

The dev server running in this checkout was started before `apps/sites/web/index.tsx` existed, so its shell does not list Sites yet ("This app is planned"). Until it restarts, the same screen with the same runtime is at `http://localhost:5173/@fs/<repo>/apps/sites/tests/harness/index.html?profile=sites-a`. Link profiles from the shell first, because the harness has no Devices panel. The Mac app picks the module up on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry` and iOS build.

## Using it

- **Draft** (web): a page tree (add page or subpage, move up or down, indent or outdent, set as home, trash and restore), a title, a text area with **Heading**, **List**, **Link to page…** and **Image** helpers, and a live preview using the same renderer as readers. **Images** lists the site's images, assets selected in Drive or Photos while Sites is open, and a labelled example record.
- **Publish** is enabled when the draft differs from the current release and has no problems. Problems include an image that no linked device holds or that is not in the site's assets, an over-long page, or no pages. Warnings cover links to unpublished pages and refused link targets.
- **Published** (web and iPhone): the release's page tree and pages. While a newer release is still arriving, a banner says what is missing, for example "Version 3 is arriving: 1 image to go (Missing: device 4f2a… is away). Showing version 2." with **Fetch now**. Images show **On this device**, **Receiving from …**, **Waiting for …**, or a plain-language **Missing: …** reason with **Retry**.
- **iPhone** opens a site in **Read** mode. **Edit** offers page selection, title, body text, adding links to other pages, and **Publish**.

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

## Dependencies and permissions

No new packages. The screens use what the clients already install: `react`, `react-native`, `lucide-react` (web) and `lucide-react-native` with `react-native-svg` (iPhone). The workspace packages used are `@suite/workspace` (including `@suite/workspace/files` for base64 on iPhone), `@suite/ui` and `@suite/contracts`. The tests use `react-dom/server` and `playwright`, both already present. No new permissions: web image import uses a file input, and the iPhone screen reads and writes no files.

## Integration needs

No shared contract change is required for the first demo. These requests are for the integration session and package owners:

1. **List the module.** Restart the dev server, or make Vite watch `apps/*/web/index.tsx` for added files. Then run `npm run mac:ui` and `npm run ios:registry` with an iOS build.
2. **A separate shared space for other readers** (from the brief). The `Workspace` service only exposes the personal space. Its file service answers only linked devices in that space or their direct sessions. Publishing to people outside the user's own devices needs (a) an API to create a group or space and invite a peer, (b) passing that space to `data` calls (already explicit), and (c) a file-serving policy for that space. Releases are self-contained (manifest, snapshots and image references), so `publish` can later copy one release into a reader space without exposing drafts.
   **Partly done** (integration session B). The workspace now has (a) `createSpace`, `invite`, `members`, `removeMember` and `spaces`, and (c) `files.share(space, hash)` with `files.requestShared(holder, hash, size, space)`, which serve a group space's current members only. `shared/share.ts` adds `shareRelease(workspace, personalSpace, readerSpace, site, release)`. It copies the snapshots, then the manifest, then a site record with `meta` (title, created, home) and `published.current`, and grants each image to the space. Drafts, pages, `assets` and `holders` stay private. `fetchSharedImage(workspace, readerSpace, image)` asks a member holder. `tests/share.test.ts` checks this on real replicas with two people: Bob reads the release, sees no draft pages, gets the image and `resolveView` shows it; Carol, not invited, is declined. **Still to build** (the screens are another session's): a **Share with a person** action that creates or picks a reader space (`spaces()`), invites a typed or Contacts-picked address and calls `shareRelease` (again after each publish, to move the pointer); a reader mode that lists `workspace.spaces()` and opens a site from a reader space read-only; and `SiteAssets` asking `fetchSharedImage` instead of `files.request` when the space is not the personal space.
3. ~~**Asset picking across apps.**~~ **Done** (integration session C): `asset.pick` answered by `asset.picked` with the same `requestId` (a separate type, so `useAssetInbox` does not also list a picked image), through `pickAsset` and the shell's picker. Drive and Photos own their records and expose read-only `export.ts` files. Verified in Chromium with `tests/picker.mjs` against the dev server: Logo.png from Drive was inserted into a new site's page text. The iPhone button is type-checked only.
4. **File API wishes** (same as Photos): `files.has(hash)` without reading the bytes, and eviction, so "keep on this device" and holder records can be maintained cheaply. **Done** (integration session B): `workspace.files.has(hash)` checks the cache without reading the bytes and `workspace.files.evict(hash)` drops them from this device only, on web (OPFS), iPhone (react-native-fs), Mac (`engine.py` RPC with the same key check as read and write), the replicas and the fixture. Adopting them in this app is still to do.
5. **Interest patterns.** If the workspace adopts `setInterest`, Sites needs `sites.site.*`, `sites.page.*`, `sites.release.*` and `sites.snap.*`. A reader-only device could subscribe to just `sites.site.`, `sites.release.` and `sites.snap.`.
6. **Document budget.** Each publish adds one release document plus one snapshot per changed page. A long-lived site approaching the SDK's per-space name budget needs pruning of old releases. This needs care so no device loses the release it is showing.

## Test results

Run on 2026-12-18 on macOS (Apple Silicon), Node 24.18.1, suite commit `811f130` plus uncommitted work from parallel sessions, SDK checkout `11afca84`.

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
- [ ] Reader spaces for other people (Integration need 2) and cross-app asset picking (Integration need 3).
- [ ] The iPhone editor is basic: no image insertion (it needs a picker dependency), tree moves, trash, home page or site rename.
- [ ] No release history screen. `restoreRelease` in `shared/store.ts` can point readers at an earlier release, but no button uses it. There is no site deletion and no pruning of old releases or snapshots.
- [ ] The web text area keeps the caret through local typing. A concurrent remote edit replaces the value and can move the caret to the end. Docs has fuller selection handling that could be adopted.
- [ ] If a device's file cache is cleared, its holder record is not withdrawn automatically. Peers asking it get a refusal and move on to another holder.
- [ ] External links need a network to open. Offline they are shown as normal links that fail to load.
- [ ] Large images (over 1 MiB) use the shared service's direct-session path. This is exercised by Photos' replicas, but not by Sites tests or between real devices.
