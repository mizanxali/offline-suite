# Offline Drive

Folders and files with drag-and-drop import, rename, move, trash, download, preview and version history. Each folder and file is its own replicated document in the personal space. File versions reference their bytes by SHA-256 through `workspace.files`, so the same bytes are stored once and shared with Photos and the other apps. Every file shows where its bytes are: on this device, available from a connected device, transferring, or unavailable with a reason and **Retry**. If two devices replace a file while apart, both versions stay openable until someone picks one or keeps both.

For example, a PDF imported on the Mac opens on the phone, a rename made on the phone travels back, and the downloaded PDF still opens on the phone with the Mac switched off. The bytes are verified against their hash every time.

## Features

- Folders, drag-and-drop import on the web and Mac, the Files picker on the iPhone, rename, move, trash, restore and delete forever.
- Previews of PDFs, images and text, chosen by sniffing the bytes rather than trusting the file name. Quick Look on the iPhone.
- Version history with **New version** and **Restore**, and a conflict box when two devices replaced a file while apart.
- Availability for every file, with downloads over the personal space up to 1 MiB and over a direct link above that.
- **Keep on this device** downloads each new version as it arrives. Turning it off frees this device's copy when another device has one.
- **Delete forever** frees the cached bytes unless another app still uses them.
- Files can be picked from Mail, Slides and Sites through the shell's picker.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=drive-a and ?profile=drive-b
```

Link the two profiles from **Devices** (create a link code in one, join in the other), then open **Drive** in both. Drag a file onto the Drive screen or choose **Upload**. Open it on the other profile to download it.

## Code layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, parsing, name cleaning, revision tips and conflicts |
| `shared/drive.ts` | Portable operations: import, new folder, rename, move, trash, delete forever, new version, restore, resolve conflict, keep as copy, holders, keep on device, `asset.selected` |
| `shared/tree.ts` | Folder tree from parent IDs, loop and orphan repair, breadcrumbs, move targets |
| `shared/transfers.ts` | Availability states, downloads with timeouts and reasons, verified reads |
| `shared/bytes.ts` | Content sniffing and MIME guesses. Re-exports SHA-256, UTF-8 and sizes from the shared `@suite/workspace/bytes` |
| `shared/useDrive.ts` | React hook for both screens (React only, no DOM or React Native imports) |
| `shared/export.ts` | Read-only producer interface for other apps and the shell's picker: `listDriveAssets`, `readDriveAsset`, `driveAssetFor`, and `driveCacheUse` for the cache rule |
| `shared/retention.ts` | The cross-app cache rule: `releaseBytes`, `decide`, `CACHE_CONSUMERS` (Drive, Photos, Slides, Mail, Sites). Photos and Slides import it from here |
| `shared/cache.ts` | Drive's actions that free bytes, without React: `setKeepHere`, `deleteForeverAndFree` |
| `web/index.tsx`, `web/drive.css` | macOS and web screen. All CSS is scoped under `.drive` |
| `ios/index.tsx`, `ios/native.ts` | React Native iPhone screen, and the wrapper around the Files picker and Quick Look |
| `tests/model.test.ts` | In-memory fixture and pure logic tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/export.test.ts` | The export against entries made by Drive's own code, and availability on a device without the bytes |
| `tests/cache.test.ts` | The cache rule, Keep off, Delete forever and reference counting across Drive, Photos, Slides and Mail |
| `tests/browser.mjs` | Real SDK in Chromium, two profiles, against the dev server |

## Data model (schema version 1)

One document per folder or file, `drive.entry.<id>`, built with `documentId('drive', 'entry', id)`. IDs are time plus random base36, because Hermes has no `crypto.randomUUID`. Entries are found with `listDocsByPrefix(data, space, 'drive.entry.')`. There is no folder listing or index document: a folder's children are the entries whose `parent` names it, so concurrent creates, renames and moves never write the same key.

| Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `meta` | map | `v` (int 1), `kind` (`folder`/`file`), `name`, `parent` (entry ID, `''` for the top level), `trashed` (bool), `created`, `edited` (int ms), `by` (address), `head` (current revision ID) | LWW per key. **Rename and move are separate keys**, so both survive |
| `rev_file` | map | `<revId>` → attachment `{ hash, size, name, mime }` | Revisions are only added, never edited |
| `rev_at`, `rev_by`, `rev_base` | map | `<revId>` → time, adding device, replaced revision (`''` for the first) | Per revision |
| `rev_set_aside` | map | `<revId>` → `true` when a person resolved a conflict against it | Per revision. It stays in the history |
| `holders` | map | `<hash>@<address>` → int ms. A device that holds the bytes. Withdrawn when that device evicts them or its cache says they are gone | Per device and hash, so it never conflicts |
| `keep` | map | `<address>` → `true` for **Keep on this device** | Per device |

- **Revisions and conflicts.** A new version names the revision it replaced in `rev_base`. Tips are revisions nothing replaced. Two devices that replace a file offline leave two tips. `head` (LWW) picks which one shows by default, and the screens show "2 versions" with **Open**, **Use this version** and **Keep as copy** for each one. Resolving sets the other tips aside. If both devices set each other aside concurrently, both tips count again, so a file is never hidden. **Restore** in the history adds the old revision as a new one. No bytes move.
- **Bytes.** `workspace.files.put` stores bytes under the space and their SHA-256. The reference carries hash, size, name and MIME type. The name and MIME type are display text only: previews sniff the bytes (`%PDF-`, PNG, JPEG, GIF, WebP, UTF-8 text), so HTML named `.pdf` shows as text and is never rendered. Photos can store the same bytes by hash, and Drive finds them in the cache without fetching.
- **Hash verification.** The shared adapter checks a received blob's SHA-256 before caching it. Drive checks again on every open, comparing the length and SHA-256 of the cached bytes with the revision's reference, and shows "Verified" or "The bytes that arrived did not match. Try again." SHA-256 uses WebCrypto where it exists and a portable implementation on Hermes.
- **Folders.** Moving a folder into itself or one of its folders is refused. Two devices moving folders into each other offline can still make a loop. Every device cuts it at the entry with the smallest ID, which shows at the top level until moved. An entry whose parent is missing also shows at the top level. Trashing a folder hides its contents without writing each child.
- **Removals.** Trash is the `trashed` field, so it can be restored and a concurrent edit cannot undo it. Trashed files keep their bytes. **Delete forever** (only from Trash) calls `removeDoc` on the entry and everything in it, then frees the bytes of all their versions on this device (see [Cache eviction](#cache-eviction-and-other-apps)). Another device frees its copy when the removal arrives while Drive is open there. A concurrent edit on another device revives the entry, and the screens show a dismissible "Restored: it was edited on another device while it was being deleted" message. Each removed name counts against the space's document budget for good, so the screens steer people to Trash.
- **Reads.** `readEntry` checks `hasDoc` first, because reading a missing name creates an empty local copy.
- **Flushing.** Every action flushes before returning.

## Availability and transfers

| State | Meaning | Actions |
| --- | --- | --- |
| **Checking this device…** | The cache (`files.has`) has not answered yet. Brief | — |
| **On this device** | The cache says it has the bytes. They are verified on every open | Preview, Save a copy |
| **Available from a connected device** | A linked device that reported holding the bytes is in `nearby` | Download, or open to download |
| **Transferring** | A request is out. Over 1 MiB it says "over a direct link" | — |
| **Unavailable** | Nobody connected holds the bytes, the holder is no longer linked, or the last request failed. The reason is shown | Retry |

- **Exact availability.** "On this device" comes from `workspace.files.has(hash)`, which reads no bytes, never from this device's own holder record. When the cache has bytes this device has not claimed (for example Photos saved the same hash), Drive records itself as a holder. When this device claims bytes the cache does not have (evicted by another app, cleared storage), Drive withdraws the claim. `has` is not a hash check, so opening still reads and verifies.
- A device records itself in `holders` after importing or after a verified download, so the phone can later serve the Mac or a browser profile. Whoever added a version is assumed to hold it only while no device has reported holding it.
- Requests use `workspace.files.request`, which uses a personal space transfer up to 1 MiB and a direct 1:1 fetch above it. Drive waits 20 s (60 s for a direct transfer) and then shows "No answer from the device that holds this file". The SDK's `data_attachment_unavailable` reasons (`declined`, `peer_gone`, `timeout`, `evicted`, `hash_mismatch`) are explained in plain words. A late arrival still completes the download.
- **Keep on this device** writes the device's address in `keep`. While it is on, each new version and each conflicting version downloads as soon as a holder is connected. Turning it off frees this device's copy of every version when another linked device has reported holding it and no app wants the bytes here, and withdraws this device's holder records. Otherwise the bytes stay and the file says why: "Still on this device: no other device has a copy yet, so it stays here." or "Still on this device: Photos keeps it here." Files that were never kept are not evicted on their own.
- **8 MiB limit.** Files are checked before reading, so a large video is never loaded. The message names the file and its size, for example: "“Holiday video.mov” is 9.0 MB. Drive keeps files up to 8 MB (8 MiB) so a transfer fits in memory on the phone. Split or compress it and try again." Sizes use 1024-based units throughout.

## Cache eviction and other apps

`workspace.files` keeps one copy of each hash per device, and `files.evict(hash)` drops it from this device only. Drive, Photos and Slides (and, through picked assets, Mail and Sites) can point at the same hash, so no app evicts on its own say. `shared/retention.ts` holds the rule, and Photos and Slides use it too:

1. Ask every app about the hash, read-only: does a record on this device still point at it (`referenced`, trash and history included), does a record ask to keep it here (`keepHere`), and which devices its records say hold it. Drive answers with `driveCacheUse` (keep: "Keep on this device" on the current or a conflicting version), Photos with `photoCacheUse` (keep: thumbnails always, originals when kept), Slides with `slideCacheUse` (every image on any slide, deleted slides and trashed decks included). Mail (every draft and letter attachment) and Sites (every site asset) are read through their existing functions and count as always wanting what they reference.
2. Keep the bytes if any app wants them here, or if any app could not be read.
3. Keep them if any record still points at them and no other **linked** device is recorded as holding them. The last known copy is never evicted.
4. Otherwise evict, and withdraw this device's holder records for the hash in Drive, Photos and Slides. Mail and Sites are never written.

So Keep off frees bytes only when another device has them, and Delete forever (no record left anywhere) frees them outright.

Holder records are reports, not proof. Two devices that turn Keep off for the same file while apart can each see the other as the remaining holder and both evict. Delete forever on one device while another edits the entry offline revives the record, but the deleting device has already freed its bytes, so the revived file may be unavailable if that device held the only copy.

## Drive → other apps

**Use in another app** publishes `{ v: 1, type: 'asset.selected', asset: { hash, size, mime, name, holder } }` with `workspace.publish`. `holder` is this device when it has the bytes, otherwise a device that reported holding them. A consumer requests the bytes with `workspace.files.request(holder, hash, size)` and waits for `asset_saved`. The event is in-process and transient.

**Read-only export (`shared/export.ts`).** It lets other apps list Drive files without writing or creating Drive documents. `listDriveAssets(data, space, net, { accept? })` returns each file's current version as an `Asset` with its folder path, the devices that reported holding it and `claimedHere`, sorted by last edit. Trashed files and files in trashed folders are left out. `claimedHere` is a holder record, not proof. The shell's picker reads this device's cache before it says "On this device", then sets the holder with `driveAssetFor`.

**Picking from another app.** Mail, Slides and Sites call `pickAsset` from `@suite/workspace/pick`. The shell lists Drive files through this export in a picker over the open app and answers with `asset.picked` (see [Shared API](../../DEVELOPMENT.md#shared-api)).

## Screens

**Web and macOS.** A file list with breadcrumbs, folder rows, availability badges, size and modified time. Drag files from Finder onto the screen, a folder row or a breadcrumb to import them there. Drag rows onto folders or breadcrumbs to move them. Rows have Rename (or double-click), Move (a folder picker) and Trash. A file's details panel has availability with Download/Retry, Keep on this device, Preview (PDF in a frame, images, text), Save a copy, Use in another app, New version, the conflict box, metadata including holders and the SHA-256, and the version history with Open and Restore. In the Mac app, Save a copy goes to `~/Downloads` without overwriting an existing file.

**iPhone.** A folder list with badges. Tap a folder to open it, tap a file for its screen, and touch and hold for Rename, Move or Trash. The file screen has availability with Download/Retry, a **Keep on this device** switch, Open, Rename, Move, New version, Use in another app, Trash, the conflict box, metadata and history. **Import** has **Choose from Files**, the system Files picker (On My iPhone, iCloud Drive, other providers; several files at once). It also lists files in the app's `Documents/Drive Import` folder, which appears in the Files app under On My iPhone, and can create a text file from typed text. **Open** shows images and text inline, and PDFs and other documents in Quick Look, from a temporary copy under the file's name. Types Quick Look cannot show go to the share sheet, and **Share or Save to Files** is always there.

**No personal space.** The web screen offers **Create workspace**, with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices and never creates a space.

## Dependencies and permissions

The screens use `react`, `react-native`, `lucide-react` (web), `lucide-react-native` with `react-native-svg` (iPhone), `react-native-fs` (iPhone file storage), plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. The iPhone also uses `@react-native-documents/picker` 12.1.0 (the Files picker, in import mode) and `@react-native-documents/viewer` 4.1.0 (Quick Look). Both work offline. No runtime permissions are needed. `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` in the iPhone Info.plist make the import folder visible in the Files app.

## Known limitations

- Concurrent renames of one entry are last-writer-wins, with no notice. Concurrent moves are last-writer-wins per entry too.
- Two files with the same name in one folder are allowed and shown side by side.
- No upload progress for large files, no multi-select, no search, no sorting options and no folder upload (dragging a folder imports nothing).
- Files are limited to 8 MiB.
- Very large trees read every entry on open. This is fine for hundreds of files and untested beyond that.
- Each eviction decision lists every Drive, Photos, Slides, Mail and Sites record once. A bulk Delete forever of thousands of files would be slow.
- Removals that arrive while Drive is closed do not free bytes on that device later.
- The cache rule lives in `apps/drive/shared` rather than a shared package, and Mail and Sites never evict.
- Each folder and file is one SDK document, and removals keep their names, so large trees count against the space's document ceiling.

## Tests

```sh
npx tsx --test apps/drive/tests/*.test.ts
node apps/drive/tests/browser.mjs          # needs npm run dev
npm run typecheck
```

**In-memory fixture and pure logic** (`tests/model.test.ts`): portable SHA-256 against Node for block-boundary lengths and a 1 MiB blob, content sniffing, name cleaning, PDF import, the 8 MiB limit (8 MiB + 1 refused with nothing written, exactly 8 MiB accepted), folders, revision tips and conflicts, conflict actions, loop and orphan repair for any input order, availability states and reasons, verified transfers, Keep on this device, the `asset.selected` event, and readers creating no empty copies.

**Real SDK in Node** (`tests/sync.test.ts`):

- The Mac imports a PDF, and the phone shows it as available from the Mac. Opening it downloads it, the SHA-256 matches, and the phone records itself as a holder. A rename on the phone reaches the Mac. With the Mac offline, the phone reads its cached copy and the hash still matches.
- An offline rename on the Mac and a move on the phone both survive.
- Opposite offline folder moves make a loop, and both devices show the same repaired tree.
- Conflicting offline versions: both devices show two versions and open each other's bytes. Resolving on one device clears the conflict everywhere, and the other version stays in history.
- With the holder offline, opening ends with "No answer" rather than waiting forever. After the Mac reconnects, the queued request is delivered and the file becomes local without another tap.
- A holder without the bytes declines, and the phone explains it.
- A 3 MiB file is fetched over the direct 1:1 path and verified.
- After a durable restart, the folder, entry, keep choice, identity and space persist, and the phone reads its cached bytes with the Mac unreachable.
- Delete forever on the Mac while the phone renames offline revives the entry with the new name.

**Cache rule** (`tests/cache.test.ts`, fixture and real SDK replicas): the pure rule, Keep off keeping the last copy, Delete forever freeing it, one hash shared by a Drive file, a slide, a Mail draft and a photo being freed only when the last reference goes, and Keep off on the phone evicting only when the Mac still holds the bytes. A removal arriving at the phone frees its copy too.

**Browser** (`tests/browser.mjs`, two linked Chromium profiles): A drops a PDF and B sees it as available from a connected device. B's Preview downloads it and shows "Verified", and A then lists B as a holder. Renames and moves travel both ways. A 9 MB upload shows the 8 MB message. The file survives a reload, with no page errors.

**Builds:** the Mac app's smoke test (`npm run mac:smoke`) checks that a blob PDF is drawn in a frame and that frames of other pages stay blocked. The iPhone client builds with the Files picker and Quick Look modules and launches in the iPhone 17 simulator.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Android → Mac:** a new text file, and a PDF picked in Android's document picker, appeared on the Mac. The picker hands out `content://` URIs, so the copy goes through `pickedPaths`.
- **Mac → Android:** a PDF uploaded on the Mac was listed as *Available from a connected device*. **Download** fetched it, **Open** showed it in Android's PDF viewer, and **Share** opened Android's chooser with the file.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the responsive file toolbar and drop area.

The app suite passed 30 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on the MacBook and iPhone with the devices separated.
- [ ] Try Choose from Files, New version and Quick Look on a physical iPhone, and the PDF preview in the Mac app's Drive screen.
- [ ] Send a file over 1 MiB between the Mac and iPhone over a direct session.
- [ ] Check Keep off and Delete forever on the Mac and iPhone storage (the browser's OPFS and the iPhone's file system).
