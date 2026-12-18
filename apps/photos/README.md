# Offline Photos

Capture or import photos, browse a gallery, mark favorites and organize albums across the Mac and iPhone with no internet. Each photo is its own replicated document in the personal space. Records and thumbnail references sync first, and thumbnails are fetched automatically from a device that holds them. Originals are fetched only when you open one, choose **Download original**, or turn on **Keep on this device**. Bytes are stored by content hash in `workspace.files`, the same cache Drive uses, so a file is stored once per device whichever app brought it.

For example, a photo of the Mac taken on the iPhone appears in the Mac's gallery, the original downloads when it is opened, and the cached image reopens later with the iPhone out of reach.

## Features

- **Take photo** with the camera, **Import** from files or the iPhone's photo library, and drag and drop on the web and Mac.
- A gallery with favorites, albums and trash. Albums merge when photos are added on two devices while apart.
- Thumbnails made on the device that imports the photo (320 px JPEG), fetched automatically by other devices.
- Originals downloaded on demand, over a direct link above 1 MiB, with clear states while waiting or when the holder is away.
- **Keep on this device**, and **Delete forever** that frees the cached bytes unless another app still uses them.
- **Save to Photos or share** on the iPhone, **Save a copy** on the web and Mac, and photos can be picked from Mail, Slides and Sites through the shell's picker.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=photos-a and ?profile=photos-b
```

Link the two profiles from **Devices**, then open **Photos** in both. **Import** on A and watch the tile and its thumbnail appear on B. Open it on B to download the original.

## Code layout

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
| `tests/export.test.ts` | The export against photos and albums made by Photos' own code, and availability on a device without the original |
| `tests/cache.test.ts` | Availability from `files.has`, Keep off, Delete forever and sharing a hash with Drive |
| `tests/browser.mjs`, `tests/harness/` | Real SDK in Chromium with two profiles. The harness mounts the web view directly, for a dev server that does not list Photos |

## Data model (schema version 1)

One document per photo, `photos.photo.<id>`, built with `documentId('photos', 'photo', id)`, and one per album, `photos.album.<id>`. IDs are time plus random base36, because Hermes lacks `crypto.randomUUID`. Records are found with `listDocsByPrefix`. There is no index document, so concurrent imports never conflict.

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
| `members` | map | `<photoId>` → int ms added. Removal deletes the key | **One key per photo**, so two devices adding different photos offline both survive |

- **Bytes never enter documents.** A record is a few hundred bytes, far below the 32 KiB group snapshot limit.
- **Thumbnails.** The longest edge is 320 px, encoded as JPEG. Quality drops (80, 65, 50, 35 on the iPhone) until the file is at most **256 KiB**, well under the 1 MiB group blob cap, so thumbnails never need a direct session. The web and Mac use a canvas, and the iPhone uses a native image resizer. Without a generator (for example a HEIC file in Chromium, which cannot decode it), an original of 256 KiB or less is its own thumbnail (same hash, no second copy), and a larger original gets no thumbnail at import. The first device with a generator that downloads the original writes one (`setThumbnail`, LWW on `files.thumb`), and the importing device then fetches it automatically.
- **Reads** check `hasDoc` first, because reading a missing name creates an empty local copy.
- **Removal.** Trash is the `trashed` flag, restorable from the Trash view, and keeps the bytes. **Delete forever** (only from Trash) calls `removeDoc`, then frees the original and thumbnail on this device unless another app still uses the hash (Drive's rule, below). Another device frees its copies when the removal arrives while Photos is open there. A concurrent edit on another device can revive the record. Deleting an album sets its `trashed` flag, and its photos stay in the library.
- **Flushing.** Each operation flushes before returning. The screens also flush on unmount, and the iPhone screen does so when the app leaves `active`.
- **No personal space.** The web screen offers **Create workspace**, with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices.

## Sync, availability and transfers

`PhotoLibrary` (in `shared/library.ts`) is the only place that requests bytes.

1. **Records** replicate as documents. `data_changed` refreshes one record.
2. **Thumbnails** are fetched automatically, at most 3 at a time, and only from a holder that is **nearby**. Holders are linked devices listed in `holders` for that hash, nearby ones first. A failed thumbnail does not retry in a loop. It retries once each time a device comes into range, or when the user taps **Retry**.
3. **Originals** are fetched only on request: opening a photo in the viewer when a holder is nearby, **Download original**, **Retry**, or **Keep on this device**. An explicit request also goes to a holder that is away. The SDK queues it and completes it after reconnect, and the screen shows "Waiting for …". `workspace.files.request` uses the group path up to 1 MiB and a direct 1:1 session above that.
4. When bytes arrive (including bytes Drive fetched for the same hash), the device records itself under `holders`, so other devices can fetch from it while the original importer is away.

**States** (`shared/availability.ts`, shown on tiles and in the viewer):

| State | Meaning | UI |
| --- | --- | --- |
| `local` | Bytes are in this device's cache | "On this device". Opens offline. **Save a copy** |
| `peer` | A linked holder is nearby | "Available from …", **Download original** |
| `transferring` | A request is in flight. `waiting` when its holder is away | Spinner, "Transferring from …" / "Waiting for …" |
| `unavailable` | `holder_away`, `no_holder`, `declined`/`evicted`, `timeout`, `peer_gone`, `rejected` | Plain-language reason and **Retry** |
| `none` | No reference, for example no thumbnail yet | "No preview yet" |

**Exact availability.** `local` comes from `workspace.files.has(hash)` (no bytes are read), never from a holder record alone. When the cache has bytes this device has not claimed (for example Drive fetched the same hash), the library records itself as a holder. When this device claims bytes the cache does not have, the claim is withdrawn.

**Keep on this device and eviction.** Turning **Keep on this device** off frees the original on this device when the shared rule allows, and the viewer says what happened: "Removed from this device. Another device still has it.", "Still on this device: no other device has a copy yet, so it stays here.", or "…Drive keeps it here." Thumbnails always stay, so a small original that is its own thumbnail stays too. The rule is in [Drive's `shared/retention.ts`](../drive/README.md#cache-eviction-and-other-apps): the bytes go only when no app wants them here, and a hash something still points at goes only when another linked device is recorded as holding it. Photos answers the rule with `photoCacheUse` in `shared/export.ts`: referenced by any photo's original or thumbnail (trashed photos included), wanted here for every thumbnail and for originals this device keeps.

The transfer machine is `idle → requesting → done | failed`. A refusal from the holder being asked moves on to the next untried holder, and fails only when none remain. A request times out after 60 s (180 s above 1 MiB). Late bytes are still accepted. If the library believes it holds a hash but the cache read returns nothing (for example, cleared browser storage), the belief and this device's holder record are withdrawn.

## Photos → other apps

**Use in another app** publishes `{ v: 1, type: 'asset.selected', asset }` with `workspace.publish`. The asset contains the original's `hash`, `size`, `mime`, display `name` and `holder`. The holder is this device when it has the bytes, otherwise the best linked holder (nearby first). The event is in-process and transient.

**Read-only export (`shared/export.ts`).** It lets other apps list photos without writing or creating Photos documents. `listPhotoAssets(data, space, net, { accept?, album? })` returns each photo's original (never the thumbnail) as an `Asset`, in gallery order, with album names, the thumbnail reference for previews, the devices that reported holding the original and `claimedHere`. Trashed photos and trashed albums are left out. `claimedHere` is a holder record, not proof. The shell's picker reads this device's cache before it says "On this device", then sets the holder with `photoAssetFor`.

**Picking from another app.** Mail, Slides and Sites call `pickAsset` from `@suite/workspace/pick`. The shell lists photos through this export in a picker over the open app and answers with `asset.picked`. Photos and Drive share bytes only through the content-hash cache, and neither writes the other's documents.

## Dependencies and permissions

The screens use `react`, `react-native`, `lucide-react` (web), `lucide-react-native` with `react-native-svg` (iPhone), `@suite/workspace`, `@suite/ui` and `@suite/contracts`. From the iPhone client they use `react-native-camera-kit` (capture), `react-native-fs` (reading files and caching image files for display), `react-native-permissions` (camera prompt), `@bam.tech/react-native-image-resizer` 3.0.11 (thumbnails) and `react-native-image-picker` 8.3.0 (library import). All of them work offline.

- **Web and macOS:** `<input type="file" accept="image/*" capture="environment">` for **Take photo** (the camera on mobile browsers, a file picker on the Mac), **Import** with multiple files, and drag and drop. No permission is needed.
- **iPhone:** camera capture asks for the camera (`NSCameraUsageDescription`). **Import** opens the system photo picker (PHPicker, up to 20 photos), which runs out of process and needs no library permission. HEIC is converted to JPEG so every device can show it. Photos over 8 MB are skipped before they are read, and `taken` is the import time, because the capture date needs full library access. The viewer's **Save to Photos or share** opens the share sheet for a downloaded original, where **Save Image** adds it to the camera roll (`NSPhotoLibraryAddUsageDescription`).

## Known limitations

- HEIC files imported in Chromium cannot be decoded there, so they show "No preview yet" until a Safari, Mac app or iPhone device makes a thumbnail.
- No multi-select in the gallery. Photos join albums one at a time from the viewer, or by importing while an album is open.
- No size accounting or automatic eviction: bytes are freed only by Keep off or Delete forever, one photo at a time. The iPhone's display cache (`Caches/photos-view`) is left to iOS to purge.
- Two devices turning Keep off for the same photo while apart can each count the other as the remaining holder and both evict. Removals that arrive while Photos is closed do not free bytes later.
- Album order is by addition time. There is no manual reordering, cover choice or album sharing beyond the personal space.
- EXIF is not read. `taken` is the file's modification time on the web, the capture time for iPhone captures and the import time for iPhone library imports.
- Each photo and album uses one SDK document. A library approaching the SDK's 1024-name peer budget per space would need partitioning or archival.

## Tests

```sh
npx tsx --test apps/photos/tests/*.test.ts
node apps/photos/tests/browser.mjs            # needs npm run dev
npm run typecheck
```

**In-memory fixture and pure logic** (`tests/model.test.ts`): one versioned document per photo with metadata in separate keys, thumbnail fallbacks and backfill, favorites, trash, restore and delete forever, gallery order, albums with per-member keys, readers creating no empty copies, the transfer state machine (next holder on refusal, timeout, retry, late bytes), availability and labels, `asset.selected`, and correcting a stale local belief.

**Real SDK in Node** (`tests/sync.test.ts`, synthetic image bytes):

- The phone adds a 600 KB photo with a 2 KB thumbnail. The Mac fetches the thumbnail by itself, but not the original. After a request, the original arrives with a matching SHA-256, and it reads back on the Mac with the phone offline, including from a freshly started library.
- A 1.5 MiB original is fetched over the direct 1:1 path.
- A phone without a thumbnail maker imports a large original. The Mac makes a thumbnail after downloading, and the phone fetches it automatically.
- Offline album edits on both devices merge on reconnect.
- A refusal shows as declined. A request to an away holder waits, times out, and completes after reconnect with **Retry**.
- **Keep on this device** fetches the original and records the choice for this device only.
- A durable restart keeps identity, space, the photo, the album and the downloaded files as local.

**Cache rule** (`tests/cache.test.ts`): availability comes from `has` without reading bytes, Keep off keeps the only copy with a note, Delete forever keeps an original a Drive file still uses, Keep off on the Mac evicts the original but not the thumbnail when the phone holds it, and a photo deleted forever on one device frees its thumbnail on the other.

**Browser** (`tests/browser.mjs`, two linked Chromium profiles): A imports a real 875 KB PNG and shows its own thumbnail. B fetches the ~30 KB thumbnail automatically and shows the original as on another device. Opening it on B downloads the original with the same SHA-256. An album created on B appears on A, and the cached original shows as local after reopening, with no page errors.

**Builds:** the iPhone client builds with the camera, thumbnail and photo picker modules and launches in the iPhone 17 simulator.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Android → Mac:** a photo imported through Android's photo picker showed as a thumbnail on the Mac, and opening it fetched the original (738 × 1600, 112 KB).
- **Mac → Android:** a photo imported on the Mac showed on the phone. **Download original** fetched it, and **Share** opened the chooser with the image.
- **Camera:** **Take photo** asked for the camera and opened the capture screen. No photo was taken.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the gallery and album controls.

The app suite passed 24 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on a MacBook and a physical iPhone with the router's internet uplink cut.
- [ ] Try camera capture, Import, phone thumbnails (including HEIC captures and the backfill) and Save Image on a physical iPhone, and measure thumbnail sizes from real photos.
- [ ] Fetch an original over 1 MiB between the Mac and the iPhone over a direct session.
- [ ] Check Keep off and Delete forever on the Mac and iPhone storage.
