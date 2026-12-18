# Offline Drive

Folders and files with drag-and-drop import, rename, move, trash, download, preview and version history. Each folder and file is its own replicated document in the personal space. File revisions reference their bytes by SHA-256 through `workspace.files`, so the same bytes are stored once and shared with Photos. Every file shows where its bytes are: on this device (asked of the cache with `files.has`), available from a connected device, transferring, or unavailable with a reason and **Retry**. **Keep on this device** downloads each new version as it arrives, and turning it off frees this device's copy when another device has one. **Delete forever** frees the cached bytes unless another app still uses them. If two devices replace a file while apart, both versions stay openable until someone picks one or keeps both.

**First demo.** A PDF imported on the Mac opens on the phone, a rename made on the phone travels back, and the downloaded PDF still opens with the Mac disconnected. The bytes are verified against the hash. This passes against the real SDK engine in Node, and in Chromium between two browser profiles (without the disconnect). It has **not** been run on the Mac app, a simulator or a physical iPhone (see [Test results](#test-results)).

## Layout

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
| `ios/index.tsx` | React Native iPhone screen |
| `tests/model.test.ts` | In-memory fixture and pure logic tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/export.test.ts` | The export against entries made by Drive's own code (fixture), and availability on a device without the bytes (real SDK replicas) |
| `tests/cache.test.ts` | The cache rule, Keep off, Delete forever and reference counting across Drive, Photos, Slides and Mail (fixture and real SDK replicas) |
| `tests/browser.mjs` | Real SDK in Chromium, two profiles, against the dev server |

## Run

```sh
npm run dev                                # then open http://localhost:5173/?profile=drive-a and ?profile=drive-b
npx tsx --test apps/drive/tests/*.test.ts
npm run typecheck
node apps/drive/tests/browser.mjs          # needs the dev server running
```

To try sync in a browser, link the two profiles from **Devices** (create a link code in one, join in the other), then open **Drive** in both. Drag a file onto the Drive screen or choose **Upload**. The Mac app picks up the screen on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry`. The integration session runs both.

## Document schema (version 1)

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
- **Bytes.** `workspace.files.put` stores bytes under the space and their SHA-256. The reference carries hash, size, name and MIME type. The name and MIME type are display text only: previews sniff the bytes (`%PDF-`, PNG, JPEG, GIF, WebP, UTF-8 text), so HTML named `.pdf` shows as text and is never rendered. The web preview uses a blob URL with the sniffed type. **Photos** can store the same bytes by hash, and Drive finds them in the cache without fetching. Drive never writes Photos' documents.
- **Hash verification.** The shared adapter checks a received blob's SHA-256 before caching it (`asset_saved`). Drive checks again on every open, comparing the length and SHA-256 of the cached bytes with the revision's reference, and shows "Verified" or "The bytes that arrived did not match. Try again." SHA-256 uses WebCrypto where it exists and a portable implementation on Hermes. The portable implementation is tested against Node's `crypto`.
- **Folders.** Moving a folder into itself or one of its folders is refused. Two devices moving folders into each other offline can still make a loop. Every device cuts it at the entry with the smallest ID, which shows at the top level until moved (tested on the real SDK). An entry whose parent is missing also shows at the top level. Trashing a folder hides its contents without writing each child.
- **Removals.** Trash is the `trashed` field, so it can be restored and a concurrent edit cannot undo it. Trashed files keep their bytes. **Delete forever** (only from Trash) calls `removeDoc` on the entry and everything in it, then frees the bytes of all their versions on this device (see [Cache eviction](#cache-eviction-and-other-apps)). Another device frees its copy when the removal arrives while Drive is open there. A concurrent edit on another device revives it, and the screens show a dismissible "Restored: it was edited on another device while it was being deleted" message. Each removed name counts against the space's document budget for good, so the screens steer people to Trash.
- **Reads.** `readEntry` checks `hasDoc` first, because reading a missing name creates an empty local copy (tested).
- **Flushing.** Every action flushes before returning. There is no typing to throttle. `workspace.onEvent` is unsubscribed on unmount and the transfer manager detaches its listener.

## Availability and transfers

| State | Meaning | Actions |
| --- | --- | --- |
| **Checking this device…** | The cache (`files.has`) has not answered yet. Brief | — |
| **On this device** | The cache says it has the bytes. They are verified on every open | Preview, Save a copy |
| **Available from a connected device** | A linked device that reported holding the bytes is in `nearby` | Download, or open to download |
| **Transferring** | A request is out. Over 1 MiB it says "over a direct link" | — |
| **Unavailable** | Nobody connected holds the bytes, the holder is no longer linked, or the last request failed. The reason is shown | Retry |

- **Exact availability.** "On this device" comes from `workspace.files.has(hash)`, which reads no bytes, never from this device's own holder record. Each version is asked once per session. When the cache has bytes this device has not claimed (for example Photos saved the same hash), Drive records itself as a holder. When this device claims bytes the cache does not have (evicted by another app, cleared storage), Drive withdraws the claim. `has` is not a hash check, so opening still reads and verifies.
- A device records itself in `holders` after importing or after a verified download, so the phone can later serve the Mac or a browser profile. Whoever added a version is assumed to hold it only while no device has reported holding it, because a device that evicts its copy withdraws its record.
- Requests use `workspace.files.request`, which uses a personal space transfer up to 1 MiB and a direct 1:1 fetch above it. Drive waits 20 s (60 s for a direct transfer) and then shows "No answer from the device that holds this file". The SDK's `data_attachment_unavailable` reasons (`declined`, `peer_gone`, `timeout`, `evicted`, `hash_mismatch`) are explained in plain words. A late arrival still completes the download (tested: a request made while the Mac was away was delivered when it reconnected).
- **Keep on this device** writes the device's address in `keep`. While it is on, each new version and each conflicting version downloads as soon as a holder is connected. Turning it off frees this device's copy of every version when another linked device has reported holding it and no app wants the bytes here, and withdraws this device's holder records. Otherwise the bytes stay and the file says why: "Still on this device: no other device has a copy yet, so it stays here." or "Still on this device: Photos keeps it here." Files that were never kept are not evicted on their own.

## Cache eviction and other apps

`workspace.files` keeps one copy of each hash per device, and `files.evict(hash)` drops it from this device only. Drive, Photos, Slides (and through picked assets Mail and Sites) can point at the same hash, so no app evicts on its own say. `shared/retention.ts` holds the rule, and Photos and Slides use it too:

1. Ask every app about the hash, read-only: does a record on this device still point at it (`referenced`, trash and history included), does a record ask to keep it here (`keepHere`), and which devices its records say hold it. Drive answers with `driveCacheUse` (keep: "Keep on this device" on the current or a conflicting version), Photos with `photoCacheUse` (keep: thumbnails always, originals when kept), Slides with `slideCacheUse` (every image on any slide, deleted slides and trashed decks included). Mail (`listMail`: every draft and letter attachment) and Sites (`listSites`: every site asset) are read through their existing functions and count as always wanting what they reference.
2. Keep the bytes if any app wants them here, or if any app could not be read.
3. Keep them if any record still points at them and no other **linked** device is recorded as holding them. The last known copy is never evicted.
4. Otherwise evict, and withdraw this device's holder records for the hash in Drive, Photos and Slides. Mail and Sites are never written.

So Keep off frees bytes only when another device has them, and Delete forever (no record left anywhere) frees them outright.

**Limits.** Holder records are reports, not proof. Two devices that turn Keep off for the same file while apart can each see the other as the remaining holder and both evict. Delete forever on one device while another edits the entry offline revives the record, but the deleting device has already freed its bytes, so the revived file may be unavailable if that device held the only copy. The rule lives in `apps/drive/shared` because no shared package has it yet.
- **8 MiB limit.** Files are checked before reading, so a large video is never loaded. The message names the file and its size, for example: "“Holiday video.mov” is 9.0 MB. Drive keeps files up to 8 MB (8 MiB) so a transfer fits in memory on the phone. Split or compress it and try again." Sizes use 1024-based units throughout.

## Drive → other apps (`asset.selected`)

**Use in another app** publishes `{ v: 1, type: 'asset.selected', asset: { hash, size, mime, name, holder } }` with `workspace.publish`. `holder` is this device when it has the bytes, otherwise a device that reported holding them. A consumer requests the bytes with `workspace.files.request(holder, hash, size)` and waits for `asset_saved`. The event is in-process and transient.

**Read-only export (`shared/export.ts`).** Like Contacts' `export.ts`, it lets other apps list Drive files without writing or creating Drive documents (tested). `listDriveAssets(data, space, net, { accept? })` returns each file's current version as an `Asset` with its folder path, the devices that reported holding it and `claimedHere`, sorted by last edit. Trashed files and files in trashed folders are left out. `claimedHere` is a holder record, not proof. The shell's picker reads this device's cache before it says "On this device", then sets the holder with `driveAssetFor`.

**Picking from another app.** Mail, Slides and Sites call `pickAsset` from `@suite/workspace/pick`. The shell lists Drive files through this export in a picker over the open app and answers with `asset.picked` (see [Shared API](../../DEVELOPMENT.md#shared-api)). This replaces Mail's direct reads of `drive.entry.*`.

## Screens

**Web and macOS.** A file list with breadcrumbs, folder rows, availability badges, size and modified time. Drag files from Finder onto the screen, a folder row or a breadcrumb to import them there. Drag rows onto folders or breadcrumbs to move them. Rows have Rename (or double-click), Move (a folder picker) and Trash. A file's details panel has availability with Download/Retry, Keep on this device, Preview (PDF in an iframe, images, text), Save a copy, Use in another app, New version, the conflict box, metadata including holders and the SHA-256, and the version history with Open and Restore.

**iPhone.** A folder list with badges. Tap a folder to open it, tap a file for its screen, and touch and hold for Rename, Move or Trash. The file screen has availability with Download/Retry, a **Keep on this device** switch, Open, Rename, Move, New version, Use in another app, Trash, the conflict box, metadata and history. **Import** has **Choose from Files**, the system Files picker (On My iPhone, iCloud Drive, other providers; several files at once). It still lists files in the app's `Documents/Drive Import` folder as a fallback and can create a text file from typed text. Sizes are checked before any file is read. The file screen's **New version** picks one file and adds it as a revision, as the web does. **Open** shows images and text inline, and PDFs and other documents in Quick Look over Drive, from a temporary copy under the file's name in `Caches/DriveOpen/<hash>/`. Types Quick Look cannot show go to the share sheet, and **Share or Save to Files** is always there.

**No personal space.** The web screen explains the situation and offers **Create workspace** with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices and never creates a space.

## Dependencies and permissions

The screens use packages the clients install: `react`, `react-native`, `lucide-react` (web), `lucide-react-native` with `react-native-svg` (iPhone), `react-native-fs` (iPhone asset storage), plus `@suite/workspace` (including `@suite/workspace/files` for base64), `@suite/ui` and `@suite/contracts`. The iPhone also uses `@react-native-documents/picker` 12.1.0 (Files picker, import mode) and `@react-native-documents/viewer` 4.1.0 (Quick Look), added to `clients/ios` by integration session E. Both work offline and are wrapped in `ios/native.ts`. No runtime permissions are requested: the Files picker and Quick Look need none. The iPhone import folder needs two Info.plist keys to be visible in the Files app (below).

## Integration needs

1. **Done** (integration session D). **iPhone Info.plist (clients/ios):** add `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` (both `true`) so `Documents/Drive Import` appears in Files → On My iPhone → Offline Suite. Without them the folder exists but people cannot put files in it.
2. **Done** (integration session E). **iPhone document picker:** `@react-native-documents/picker` backs Import (**Choose from Files**) and **New version**. The Drive Import folder stays as a fallback.
3. **Done** (integration session E). **In-app PDF preview on iPhone:** Quick Look through `@react-native-documents/viewer` (chosen over `react-native-webview`: a system viewer with no web content). The share sheet remains for types Quick Look cannot show.
4. **Done** (integration sessions D and E). **Mac app downloads and PDF preview:** the Swift host saves blob and data downloads to `~/Downloads` without overwriting (`report 2.pdf`), so **Save a copy** works. The page's CSP now has `frame-src blob:`, and the host lets the app page navigate a subframe to its own blobs (`blob:suite://app/…`) only, so the PDF preview iframe loads. `npm run mac:smoke` checks that a blob PDF is drawn in an iframe (from a snapshot) and that a frame of a `suite://` page stays blocked.
5. ~~**Shared file cache.**~~ **Done.** `workspace.files.has(hash)` and `workspace.files.evict(hash)` (integration session B) are adopted: availability comes from `has`, Keep off and Delete forever evict, and the rule in `shared/retention.ts` counts references across Drive, Photos, Slides, Mail and Sites (see [Cache eviction](#cache-eviction-and-other-apps)). **Open for the integration session:** move `retention.ts` to `@suite/workspace` (or give Mail and Sites a `…CacheUse` export) so every app that references hashes takes part by contract rather than through their store functions, and so Mail and Sites can evict too.
6. **Large files over a direct session:** files over 1 MiB use `fetchAttachment` to the holder's 1:1 space. It works between Node replicas (3 MiB tested). On real devices the integration session should confirm the direct session exists before fetching, as DEVELOPMENT.md notes, and test a larger file between the Mac and iPhone separately.
7. **Document budget:** each folder and file is one SDK document, and removals keep their names. Large trees count against the space's document ceiling.

## Test results

### Native pickers and previews (integration session E, 2026-12-18)

`npm run typecheck` passes. `npx tsx --test apps/drive/tests/*.test.ts`: **30/30 pass** (these do not cover the iPhone screen). The iPhone client compiles and links with the new native modules (Debug simulator build after `npm run ios:pods`, and `npm run ios:check` passes), Metro bundles the app (`npm run ios:bundle`), and that bundle launches to the launcher in the iPhone 17 simulator (iOS 26.5) under a throwaway bundle ID with every new TurboModule registered. No screen was opened in the simulator, and nothing was run on a physical iPhone. So **Choose from Files**, **New version** and Quick Look opening are type-checked and built but not tapped. On the Mac, `npm run mac:ui` and `npm run mac:smoke` pass, including a blob PDF drawn in an iframe; the Drive screen's own Preview was not opened in the Mac app.

### Cache adoption (2026-12-18)

Suite commit `0fe4a8b` plus uncommitted work from parallel sessions, SDK checkout `11afca84`, Node 24.18.1, macOS on Apple Silicon. `npx tsx --test apps/drive/tests/*.test.ts apps/photos/tests/*.test.ts apps/slides/tests/*.test.ts`: **83/83 pass**, three consecutive runs. Drive's share: model 13/13, export 2/2, sync 9/9 and the new `tests/cache.test.ts` 6/6. `npm run typecheck` exits 0, and the three apps' tests type-check with a temporary config extending the root one.

`tests/cache.test.ts`:
- **Pure rule:** wanted anywhere keeps, an unreadable app keeps, a referenced hash with only this device or an unlinked device as holder stays (last copy), another linked holder or no reference evicts.
- **Fixture** (one device, so no other holder can exist): Keep off on an imported file keeps it as the last copy, with the note, the holder record and the bytes intact. Delete forever then evicts it (`has` and `read` both empty). Evicting again is harmless.
- **Fixture, reference counting:** one PNG hash in a Drive file, on a slide, in a Mail draft and as a Photos photo (its own thumbnail). Drive Delete forever keeps it (wanted by Photos, Slides and Mail). Removing the Mail attachment and deleting the photo forever still keeps it (Slides). Removing the image from the slide frees it and withdraws the slide's holder record. An app that cannot be read blocks eviction.
- **Real SDK replicas:** the phone downloads a Mac file and keeps it. A Photos record on the phone keeping the same hash wins over Drive's Keep off. With that released, Keep off on the phone evicts (held by the Mac), says "Removed from this device. The Mac still has it.", shows the file as available from the Mac, and withdraws the phone's holder records in Drive and Photos on both devices. Keep off on the Mac then keeps the last copy.
- **Real SDK replicas:** Delete forever on the Mac frees the Mac's bytes. When the removal reaches the phone, releasing the removed entry's versions (what `useDrive` does on a peer removal) frees the phone's copy.
- Two existing real SDK tests now ask the cache first and assert the new "checking" state.

**Not run:** the screens' new paths (`useDrive.setKeep`, `deleteForever`, the peer-removal handler and the Keep note) are type-checked only. `useDrive` is React and is exercised through `shared/cache.ts`, which it calls. No browser, Mac app, simulator or iPhone run, so OPFS and react-native-fs `has`/`evict` were not exercised by Drive.

### Earlier runs

Run on 2026-12-18 with suite commit `1ab0754` (plus uncommitted work from parallel sessions), SDK checkout `11afca84`, Node 24.18.1, macOS on Apple Silicon.

**In-memory fixture and pure logic** (`createTestWorkspace`: one device, no networking, merging or persistence): **13/13 pass** in `tests/model.test.ts`.
- Portable SHA-256 against Node for block-boundary lengths and a 1 MiB blob, and the "abc" vector
- Content sniffing (PDF, PNG, JPEG, HTML named `.pdf` stays text, binary), UTF-8, sizes
- Name cleaning (separators, control characters, `..`, length)
- PDF import: separate meta keys, attachment reference, holder, stored bytes verify
- 8 MiB limit: 8 MiB + 1 refused with the message and nothing written, empty files refused, exactly 8 MiB accepted
- Folders: create, nested path, refuse moves into itself, move, rename, trash hides contents, restore, delete forever with contents
- Revision tips, conflicts, set aside, both-set-aside fallback
- Conflict actions: Keep as copy, Use this version, Restore. Every version stays in history
- Loop and orphan repair is the same for any input order
- Availability states and reasons
- Transfers: verified read, length mismatch shows as damaged, missing bytes, no holder, unlinked holder, close and resume
- Keep on this device and the exact `asset.selected` event
- Reading an unknown entry creates no empty copy

**Real SDK in Node** (`createReplicas`: the engine's WebAssembly build behind real `Workspace`s and the real `Files` adapter, two replicas linked into one personal space over in-memory links): **9/9 pass** in `tests/sync.test.ts`, and passed 8 more repeated runs.
- **First demo:** the Mac imports a PDF, and the phone shows it as available from the Mac. Opening it downloads it, the bytes equal the original and the SHA-256 matches, and the phone records itself as a holder. A rename on the phone reaches the Mac. With the Mac offline, the phone reads its cached copy and the hash still matches.
- Offline rename on the Mac and move on the phone both survive after reconnecting, and the documents converge.
- Opposite offline folder moves make a loop. Both devices show the same repaired tree.
- Conflicting offline revisions: both devices show two versions, and each opens the other's bytes (fetched and verified). Resolving on one device clears the conflict everywhere, and the other version stays in history.
- Holder offline: the file shows "unavailable, not connected", and opening it ends with "No answer" rather than waiting forever. After the Mac reconnects, the queued request is delivered and the file becomes local without another tap.
- A holder without the bytes declines, and the phone shows "The other device no longer has this version."
- A 3 MiB file is fetched over the direct 1:1 path (shown as "over a direct link") and verified.
- Durable restart of both replicas: the folder, entry, keep choice, identity and space persist, and the phone reads its cached bytes with the Mac unreachable. In the harness, assets live in memory per replica and survive restart. Platform storage (OPFS, Application Support) is not covered.
- Delete forever on the Mac while the phone renames offline revives the entry with the new name.

**Real SDK in Chromium** (`tests/browser.mjs`: headless Playwright against the running `npm run dev`, fresh profiles `drive-a` and `drive-b` linked through Devices over the BroadcastChannel tab transport): **pass**, 3 runs.
- A drops a PDF (a synthetic drop event carrying a real `File`) and it shows "On this device". B sees it as "Available from a connected device". B's Preview downloads it, shows "Verified" and a PDF iframe, and the badge becomes "On this device". A then lists B as a holder.
- B renames and A sees the new name. A creates a folder and moves the file through the Move dialog. B sees it inside the folder, still on its device.
- A 9 MB upload shows the 8 MB message. Use in another app runs without errors. B reloads and the file is still on its device. No page errors.
- Tabs on one origin cannot be separated, so the offline read is covered by the Node replicas. Headless Chromium has no PDF viewer, so the iframe content itself was not seen.

**Typecheck:** `npm run typecheck` passes for the whole project (exit 0), including the other sessions' in-progress files at the time of the run.

**Not run:** the native Mac app (WKWebView), the iPhone simulator and a physical iPhone. The iPhone screen type-checks but has never been rendered. Its import folder, share sheet PDF opening, `Alert.prompt` and `ActionSheetIOS` menus, and the pure-JS SHA-256 speed on Hermes (about 8 MiB per open) are unverified. No Bonjour, WebRTC Direct or internet-disconnected test was run.

## Remaining work and gaps

- [ ] Integration session: `npm run mac:ui`, `npm run ios:registry` and an iOS build to include Drive, then run the first demo on the MacBook and iPhone with the devices separated, and record the result.
- [ ] Try Choose from Files, New version and Quick Look on a physical iPhone, and the PDF preview in the Mac app's Drive screen.
- [ ] Test a file over 1 MiB between the Mac and iPhone over a direct session.
- [ ] Concurrent renames of one entry are LWW: one name wins without a notice. Concurrent moves are LWW per entry too.
- [ ] Two files with the same name in one folder are allowed and shown side by side, as in Google Drive.
- [ ] No upload progress for large files, no multi-select, no search, no sorting options, and no folder upload (drag a folder imports nothing).
- [ ] Very large trees read every entry on open. Fine for hundreds of files, untested beyond that.
- [ ] Each eviction decision lists every Drive, Photos, Slides, Mail and Sites record once. Fine for one file at a time; a bulk Delete forever of thousands of files would be slow.
- [ ] Removals that arrive while Drive is closed do not free bytes on that device later.
