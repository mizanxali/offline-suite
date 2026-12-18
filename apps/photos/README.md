# Offline Photos

Capture or import photos, browse a gallery, mark favorites, and organize albums across the Mac and iPhone with no internet. Each photo is its own replicated document in the personal space. Records and thumbnail references sync first. Thumbnails are fetched automatically from a device that holds them. Originals are fetched only when you open one, choose **Download original**, or turn on **Keep on this device**. Turning it off frees the original here when another device has it (thumbnails stay). What is on this device is asked of the cache (`files.has`), not taken from holder records. Bytes are stored by content hash in `workspace.files`, the same cache Drive uses, so a file is stored once per device whichever app brought it.

**First demo.** An iPhone photo of the Mac appears in the Mac gallery, the original downloads on demand and the cached image reopens offline. This passes against the real SDK engine in Node with synthetic image bytes, and in Chromium with two linked browser profiles and a real PNG. It has **not** been run on a simulator, the native Mac app or a physical iPhone (see [Test results](#test-results)).

## Layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, parsing, views (all, favorites, album, trash), sorting, MIME and size helpers |
| `shared/photos.ts` | Portable operations: add a photo (original + thumbnail), thumbnail fallback and backfill, holder records, favorite, trash, delete, keep, albums, `asset.selected` |
| `shared/availability.ts` | Pure transfer state machine and availability derivation (local, from a peer, transferring, unavailable) |
| `shared/library.ts` | `PhotoLibrary` controller: loads records, follows `data_changed`, auto-fetches thumbnails, fetches originals on demand, retry, keep, holder records, thumbnail backfill. No React, DOM or React Native imports |
| `shared/usePhotos.ts` | React hooks shared by both screens (`useLibrary`, `useImageSource`) plus labels |
| `shared/export.ts` | Read-only producer interface for other apps and the shell's picker: `listPhotoAssets`, `listPhotoAlbums`, `readPhotoAsset`, `photoAssetFor`, and `photoCacheUse` for the cache rule |
| `web/index.tsx`, `web/photos.css`, `web/thumbnail.ts` | macOS and web screen. Thumbnails use `createImageBitmap` and a canvas. CSS is scoped under `.photos` |
| `ios/index.tsx` | React Native iPhone screen with camera capture and library import |
| `ios/media.ts` | iPhone native helpers: `makeThumbnail` (image resizer), `pickFromLibrary` (system photo picker) and `shareImage` (share sheet, for Save Image) |
| `tests/model.test.ts` | In-memory fixture and pure state machine tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/export.test.ts` | The export against photos and albums made by Photos' own code (fixture), and availability on a device without the original (real SDK replicas) |
| `tests/cache.test.ts` | Availability from `files.has`, Keep off, Delete forever and sharing a hash with Drive (fixture and real SDK replicas) |
| `tests/browser.mjs`, `tests/harness/` | Real SDK in Chromium with two profiles. The harness mounts the web view while the shell's dev server does not list Photos yet |

## Run

```sh
npm run dev                                   # already running in this checkout
npx tsx --test apps/photos/tests/*.test.ts
npm run typecheck
node apps/photos/tests/browser.mjs            # needs the dev server
```

Manual browser check: open `http://localhost:5173/?profile=photos-a` and `?profile=photos-b`, link them from **Devices**, then open **Photos** in both. **Import** on A and watch the tile and its thumbnail appear on B. Open it on B to download the original.

The dev server that was already running when this module was added does **not** list Photos. Its shell shows "This app is planned", because Vite does not watch `apps/` for new files outside its root. A restart of the dev server fixes this, and that belongs to the integration session. Until then, the same screen with the same runtime is at `http://localhost:5173/@fs/<repo>/apps/photos/tests/harness/index.html?profile=photos-a`. Link profiles from the shell first, since the harness has no Devices panel. The Mac app picks up the module on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry`.

## Document schema (version 1)

One document per photo, `photos.photo.<id>`, built with `documentId('photos', 'photo', id)`. One per album, `photos.album.<id>`. IDs are time plus random base36, because Hermes lacks `crypto.randomUUID`. Records are found with `listDocsByPrefix`. There is no index document, so concurrent imports never conflict.

**`photos.photo.<id>`**

| Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `files` | map | `original` → attachment `{hash, size, name, mime}`. `thumb` → attachment (optional) | LWW per key. Backfilling a thumbnail never touches `original` |
| `meta` | map | `v` (int 1), `name`, `mime`, `source` (`camera`/`import`) as text. `width`, `height`, `taken`, `created`, `thumb_w`, `thumb_h` as int. `favorite`, `trashed` as bool | LWW per key, so a favorite on one device and a rename on another both survive |
| `holders` | map | `<hash>:<address>` → int ms | One key per device and hash. Any device can serve bytes it recorded. Withdrawn when that device evicts them or its cache says they are gone |
| `kept` | map | `<address>` → `true` | "Keep on this device", per device |

**`photos.album.<id>`**

| Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `meta` | map | `v` (int 1), `name` (text), `created` (int), `trashed` (bool) | LWW per key |
| `members` | map | `<photoId>` → int ms added. Removal deletes the key | **One key per photo**, so two devices adding different photos offline both survive (tested) |

- **Bytes never enter documents.** A record is a few hundred bytes, far below the 32 KiB group snapshot limit.
- **Thumbnails.** On web and macOS, the longest edge is 320 px, encoded as JPEG. Quality drops until the file is at most **256 KiB**, well under the 1 MiB group blob cap, so thumbnails never need a direct session. Without a generator (the iPhone today, or an undecodable format such as HEIC in Chromium), an original of 256 KiB or less is its own thumbnail (same hash, no second copy). Larger originals get no thumbnail at import. The first device with a generator that downloads the original writes one (`setThumbnail`, LWW on `files.thumb`), and the importing phone then fetches it automatically (tested).
- **Reads** check `hasDoc` first, because reading a missing name creates an empty local copy.
- **Removal.** Trash is the `trashed` flag, restorable from the Trash view, and keeps the bytes. **Delete forever** (`PhotoLibrary.deleteForever`) calls `removeDoc` and is offered only from Trash. It then frees the original and thumbnail on this device unless another app still uses the hash (Drive's rule, below). Another device frees its copies when the removal arrives while Photos is open there. A concurrent edit on another device can revive the record, as the SDK documents. Deleting an album sets its `trashed` flag. Its photos stay in the library.
- **Flushing.** Each operation is one discrete action and flushes before returning. The screens also `flushAll` on unmount, and the iPhone screen does so when the app leaves `active`.
- **No personal space.** The web screen explains the situation and offers **Create workspace**, with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices.

## Sync, availability and transfers

`PhotoLibrary` (in `shared/library.ts`) is the only place that requests bytes. The steps run in this order.

1. **Records** replicate as documents. `data_changed` refreshes one record.
2. **Thumbnails** are fetched automatically, at most 3 at a time, and only from a holder that is **nearby** (`snapshot().nearby`). Holders are linked devices listed in `holders` for that hash, nearby ones first. A failed thumbnail does not retry in a loop. It retries once each time a device comes into range, or when the user taps **Retry**.
3. **Originals** are fetched only on request: opening a photo in the viewer when a holder is nearby, **Download original**, **Retry**, or **Keep on this device**. An explicit request also goes to a holder that is away. The SDK queues it and completes it after reconnect, and the screen shows "Waiting for …". `workspace.files.request` uses the group path up to 1 MiB and a direct 1:1 session above that. Both are tested in replicas.
4. When bytes arrive (`asset_saved`, including bytes Drive fetched for the same hash), the device records itself under `holders`. Other devices can then fetch from it while the original importer is away.

**States** (`shared/availability.ts`, shown on tiles and in the viewer):

| State | Meaning | UI |
| --- | --- | --- |
| `local` | Bytes are in this device's cache | "On this device". Opens offline. **Save a copy** |
| `peer` | A linked holder is nearby | "Available from …", **Download original** |
| `transferring` | A request is in flight. `waiting` when its holder is away | Spinner, "Transferring from …" / "Waiting for …" |
| `unavailable` | `holder_away`, `no_holder`, `declined`/`evicted`, `timeout`, `peer_gone`, `rejected` | Plain-language reason and **Retry** |
| `none` | No reference, for example no thumbnail yet | "No preview yet" |

**Exact availability.** `local` comes from `workspace.files.has(hash)` (no bytes are read), asked for every hash before the library's first state and for each new record after. A holder record alone never makes a photo local. When the cache has bytes this device has not claimed (for example Drive fetched the same hash), the library records itself as a holder. When this device claims bytes the cache does not have, the claim is withdrawn.

**Keep on this device and eviction.** Turning **Keep on this device** off frees the original on this device when the shared rule allows, and the viewer says what happened: "Removed from this device. Another device still has it.", "Still on this device: no other device has a copy yet, so it stays here.", or "…Drive keeps it here." Thumbnails always stay, so a small original that is its own thumbnail stays too. The rule is in Drive's `shared/retention.ts`: the bytes go only when no app (Drive, Photos, Slides, Mail, Sites) wants them here, and a hash something still points at goes only when another linked device is recorded as holding it. After eviction this device's holder records for the hash are withdrawn in Photos, Drive and Slides. Photos answers the rule with `photoCacheUse` in `shared/export.ts`: referenced by any photo's original or thumbnail (trashed photos included), wanted here for every thumbnail and for originals this device keeps.

The transfer machine is `idle → requesting → done | failed`. A refusal (`data_attachment_unavailable`) from the holder being asked moves on to the next untried holder, and fails only when none remain. A request times out after 60 s (180 s above 1 MiB). Late bytes are still accepted. If the library believes it holds a hash but the cache read returns nothing (for example, cleared browser storage), the belief and this device's holder record are withdrawn.

## Photos → other apps

**Use in another app** publishes `{ v: 1, type: 'asset.selected', asset }` with `workspace.publish`. The asset contains the original's `hash`, `size`, `mime`, display `name` and `holder`. The holder is this device when it has the bytes, otherwise the best linked holder (nearby first). The event is in-process and transient. Photos never writes Drive's documents.

**Read-only export (`shared/export.ts`).** Like Contacts' `export.ts`, it lets other apps list photos without writing or creating Photos documents (tested). `listPhotoAssets(data, space, net, { accept?, album? })` returns each photo's original (never the thumbnail) as an `Asset`, in gallery order, with album names, the thumbnail reference for previews, the devices that reported holding the original and `claimedHere`. Trashed photos and trashed albums are left out. `claimedHere` is a holder record, not proof. The shell's picker reads this device's cache before it says "On this device", then sets the holder with `photoAssetFor`.

**Picking from another app.** Mail, Slides and Sites call `pickAsset` from `@suite/workspace/pick`. The shell lists photos through this export in a picker over the open app and answers with `asset.picked`. This replaces Mail's direct reads of `photos.photo.*`. The two apps share bytes only through the content-hash cache.

## Dependencies and permissions

The screens use packages the clients install: `react`, `react-native`, `lucide-react` (web), `lucide-react-native` with `react-native-svg` (iPhone), and from the iOS client, `react-native-camera-kit` (capture), `react-native-fs` (reading files and caching image files for display), `react-native-permissions` (camera prompt), `@bam.tech/react-native-image-resizer` 3.0.11 (thumbnails) and `react-native-image-picker` 8.3.0 (library import). The last two were added to `clients/ios` by integration session E and work offline. The workspace packages used are `@suite/workspace` (including `@suite/workspace/files` for base64) and `@suite/ui`/`@suite/contracts`.

- **Web/macOS:** `<input type="file" accept="image/*" capture="environment">` for **Take photo** (opens the camera on mobile browsers and a file picker on the Mac), **Import** with multiple files, and drag and drop. No permission is needed for file input. In WKWebView, check that the file input opens the standard panel.
- **iPhone:** camera capture with `react-native-camera-kit` (`NSCameraUsageDescription`, which now mentions Photos). **Import** opens the system photo picker (PHPicker, up to 20 photos). It runs out of process and needs no library permission. `NSPhotoLibraryUsageDescription` is still declared. HEIC is converted to JPEG (`assetRepresentationMode: 'compatible'`) so every device can show it. Photos over 8 MB are skipped before they are read, and `taken` is the import time, because the capture date needs full library access. Thumbnails are made on the phone: the longest edge is scaled to 320 px and encoded as JPEG at quality 80, 65, 50 or 35 until the file is at most 256 KiB, like the web maker. With a maker present the phone also backfills thumbnails for originals it downloads. The viewer's **Save to Photos or share** opens the share sheet for a downloaded original, where **Save Image** adds it to the camera roll (`NSPhotoLibraryAddUsageDescription`).

## Integration needs

1. **Restart the dev server**, or make Vite watch `apps/*/web/index.tsx` for added files, so the shell lists Photos (and any other newly added app). Then run `npm run mac:ui` and `npm run ios:registry` / an iOS build to include the module.
2. **Done** (integration session E). `NSCameraUsageDescription` reads "Scan link codes, take photos for Offline Photos and show your camera in Meet video calls."
3. **Done** (integration session E). **iPhone thumbnails:** `@bam.tech/react-native-image-resizer` 3.0.11, passed as `makeThumbnail` in `ios/index.tsx` (`ios/media.ts`).
4. **Done** (integration session E). **Library import:** `react-native-image-picker` 8.3.0 (PHPicker) with `NSPhotoLibraryUsageDescription`. **Save to the camera roll** uses the share sheet's Save Image with `NSPhotoLibraryAddUsageDescription`. `@react-native-camera-roll/camera-roll` was tried and dropped: its save re-reads the new asset, which fails under add-only access and would report an error after a successful save.
5. **HEIC.** iPhone camera-kit captures are JPEG. HEIC files imported in Chromium cannot be decoded, so they get no generated thumbnail and show "No preview yet" until a WKWebView/Safari device backfills one. Show the original only where the platform decodes it.
6. **Large originals.** Fetches above 1 MiB use `fetchAttachment` over a direct 1:1 session. This works in the replicas, but it is untested between the Python Mac helper and the iPhone, or the browser and the iPhone. ~~Shared API wish: `files.has(hash)` and eviction.~~ **Done:** `workspace.files.has` and `workspace.files.evict` (integration session B) are adopted for exact availability, Keep off and Delete forever, with reference counting across apps through Drive's `shared/retention.ts`. **Open for the integration session:** that rule should move to `@suite/workspace` so it is a shared contract rather than a Drive module Photos imports.
7. ~~**Consumers of `asset.selected`**~~ **Done for Slides, Mail and Sites** (integration session C) through `pickAsset` and the shell's picker, which reads this app's `export.ts`. Docs does not use it yet. The picker shows a file icon, not the thumbnail.

## Test results

### Native thumbnails and import (integration session E, 2026-12-18)

`npm run typecheck` passes. `npx tsx --test apps/photos/tests/*.test.ts`: **24/24 pass** (these do not cover the iPhone screen). The iPhone client compiles and links with the new native modules (Debug simulator build after `npm run ios:pods`, and `npm run ios:check` passes), Metro bundles the app (`npm run ios:bundle`), and that bundle launches to the launcher in the iPhone 17 simulator (iOS 26.5) under a throwaway bundle ID with every new TurboModule registered. No screen was opened in the simulator, and nothing was run on a physical iPhone. So Import, phone-made thumbnails and Save Image are type-checked and built but not tapped, and the resizer's output size and quality on real photos are unmeasured.

### Cache adoption (2026-12-18)

Suite commit `0fe4a8b` plus uncommitted work from parallel sessions, SDK checkout `11afca84`, Node 24.18.1, macOS on Apple Silicon. Drive, Photos and Slides tests together: **83/83 pass**, three consecutive runs. Photos' share: model 11/11, export 2/2, sync 7/7 and the new `tests/cache.test.ts` 4/4. `npm run typecheck` exits 0, and the tests type-check with a temporary config extending the root one.

`tests/cache.test.ts`:
- **Fixture:** a photo whose holder record was removed still shows its original as local, the cache was asked with `has` (no read), and the library records itself as holder again. Keep off on the only copy keeps it with the "no other device" note, also in `state.notes`. A small original that is its own thumbnail stays with its own note. Delete forever frees the thumbnail but keeps the original while a Drive file points at it and no other device has it. A Drive entry kept on this device makes the hash "wanted" by Drive.
- **Real SDK replicas:** the Mac keeps a phone photo and receives the original. Keep off on the Mac evicts the original (the phone holds it) but not the thumbnail, the original shows "available from the phone", and the phone sees the Mac's holder record withdrawn. Keep off on the phone then keeps the last copy.
- **Real SDK replicas:** a photo deleted forever on the phone frees its bytes there, and the Mac's running library frees its thumbnail when the removal arrives.
- Changed existing tests: the model test for a stale holder record now expects it withdrawn at start (the cache is asked, the record is not trusted). The real SDK "missing bytes" test closes the phone's library before writing its false claim, because a running library now withdraws it. A real SDK wait guards against a record not yet listed.

**Not run:** the screens' Keep note and Delete forever button are type-checked only. No browser, Mac app, simulator or iPhone run, so OPFS and react-native-fs `has`/`evict` were not exercised by Photos. The iPhone display cache (`Caches/photos-view`) is not evicted with the original.

### Earlier runs

Run on 2026-12-18 on macOS (Apple Silicon), Node 24.18.1, suite commit `1ab0754` plus uncommitted work from parallel sessions, SDK checkout `11afca84`.

**In-memory fixture and pure logic** (`createTestWorkspace`: one device, no networking, merging or persistence): **11/11 pass** in `tests/model.test.ts`.
- One versioned document per photo, with metadata in separate keys. The original and thumbnail are in the file cache with holder records.
- A tiny original is its own thumbnail. A large one without a generator gets none. A generator that is broken or too big falls back the same way.
- The library backfills a thumbnail and the source dimensions.
- Favorites, trash, restore and delete forever. Gallery order.
- Albums: per-member keys, add, remove, rename, trash. Album views hide trashed photos.
- Reading unknown records creates no empty copy. Parsing tolerates malformed input.
- The transfer state machine: next holder on refusal, timeout, retry, late bytes.
- Availability derivation and labels.
- `asset.selected` publishing.
- A stale local belief is corrected on read.

**Real SDK in Node** (`createReplicas`: the engine's WebAssembly build behind real `Workspace`s, two replicas named `mac` and `phone` linked over in-memory links, synthetic byte arrays as images): **7/7 pass** in `tests/sync.test.ts`, three consecutive runs.
- **First demo.** The phone adds a 600 KB "photo" with a 2 KB thumbnail. The Mac shows the record and fetches the thumbnail by itself (bytes and SHA-256 verified). The original is **not** fetched without asking. After `requestOriginal`, the state goes `transferring → local`, and the bytes match by `deepEqual` and SHA-256. The phone learns the Mac's holder records, and the documents converge. With the phone offline, the cached original reads back on the Mac, including from a freshly started library.
- A 1.5 MiB original is fetched over the direct 1:1 path on request.
- A phone without an image library imports a large original. The Mac backfills a thumbnail after downloading, and the phone fetches that thumbnail automatically.
- Offline album edits on both sides merge on reconnect. The Mac adds `c`, removes `a` and renames, while the phone adds `d` and creates a second album. The result has members `b, c, d`, the new name, and both albums.
- Missing bytes: a refusal shows `unavailable/declined`. Holder away: a request waits, times out to `unavailable`, and after reconnect **Retry** completes it.
- **Keep on this device** fetches the original, records the keep for this device only, and completes for a photo kept while its holder was away.
- Durable restart of the Mac with the phone away keeps identity, the space, the photo record, the album, and the downloaded original and thumbnail as `local`.

**Browser, web client** (`tests/browser.mjs`: headless Chromium via Playwright against the running dev server, durable profiles `photos-a`/`photos-b` linked through the shell's Devices panel over the BroadcastChannel tab transport, Photos mounted through `tests/harness/` because the running shell does not list it yet): **pass, 3 of 3 runs**.
- A imports a real 875 KB noisy PNG. A shows its own canvas-made thumbnail.
- B shows the tile and fetches the ~30 KB JPEG thumbnail automatically. Before the photo is opened, B's original badge reads "On another device".
- Opening it on B downloads the original. Its SHA-256 equals A's file.
- An album B creates from the viewer appears on A.
- After B reopens, the cached original shows as local and renders.
- There were no page errors.

Tabs on one origin cannot be separated, so the network break is covered only by the Node replicas. Screens were also checked by screenshot (gallery grid, viewer panel).

**Not run:** the native Mac app, the iPhone simulator, a physical iPhone (no device was available to this session), the camera path of `ios/index.tsx` (`react-native-camera-kit` capture → `react-native-fs` read), React Native rendering of `file://` cache images, WebRTC Direct and Bonjour transports, real JPEG/HEIC decoding on iOS, and anything with the router uplink cut. The iPhone screen is type-checked only.

**Typecheck:** `npm run typecheck` passes for the whole project (exit 0), including other sessions' in-progress files at the time of the run. Tests and the harness are outside the root `tsconfig` include list, as for the other apps.

## Remaining gaps

- [ ] Integration: dev server restart, `npm run mac:ui`, `npm run ios:registry`, then the first demo on a MacBook and physical iPhone with the uplink cut. Record the results here.
- [ ] Try Import, phone thumbnails (including HEIC captures and the backfill) and Save Image on a physical iPhone.
- [ ] No multi-select in the gallery. Photos join albums one at a time from the viewer, or by importing while an album is open.
- [ ] No size accounting or automatic eviction: bytes are freed only by Keep off or Delete forever, one photo at a time. The iPhone's display cache (`Caches/photos-view`) is left to iOS to purge.
- [ ] Two devices turning Keep off for the same photo while apart can each count the other as the remaining holder and both evict (holder records are reports). Removals that arrive while Photos is closed do not free bytes later.
- [ ] Album order is by addition time. There is no manual reordering, cover choice or album sharing beyond the personal space.
- [ ] EXIF is not read. `taken` is the file's modification time on web, the capture time for iPhone captures and the import time for iPhone library imports. Orientation relies on `createImageBitmap`'s default `from-image`.
- [ ] Each photo and album uses one SDK document. A library approaching the SDK's 1024-name peer budget per space needs partitioning or archival.
