# Offline Drive

Folders and files with drag-and-drop import, rename, move, trash, download, preview and version history. Each folder and file is its own replicated document in the personal space. File revisions reference their bytes by SHA-256 through `workspace.files`, so the same bytes are stored once and shared with Photos. Every file shows where its bytes are: on this device, available from a connected device, transferring, or unavailable with a reason and **Retry**. **Keep on this device** downloads each new version as it arrives. If two devices replace a file while apart, both versions stay openable until someone picks one or keeps both.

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
| `shared/export.ts` | Read-only producer interface for other apps and the shell's picker: `listDriveAssets`, `readDriveAsset`, `driveAssetFor` |
| `web/index.tsx`, `web/drive.css` | macOS and web screen. All CSS is scoped under `.drive` |
| `ios/index.tsx` | React Native iPhone screen |
| `tests/model.test.ts` | In-memory fixture and pure logic tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/export.test.ts` | The export against entries made by Drive's own code (fixture), and availability on a device without the bytes (real SDK replicas) |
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
| `holders` | map | `<hash>@<address>` → int ms. A device that holds the bytes | Per device and hash, so it never conflicts |
| `keep` | map | `<address>` → `true` for **Keep on this device** | Per device |

- **Revisions and conflicts.** A new version names the revision it replaced in `rev_base`. Tips are revisions nothing replaced. Two devices that replace a file offline leave two tips. `head` (LWW) picks which one shows by default, and the screens show "2 versions" with **Open**, **Use this version** and **Keep as copy** for each one. Resolving sets the other tips aside. If both devices set each other aside concurrently, both tips count again, so a file is never hidden. **Restore** in the history adds the old revision as a new one. No bytes move.
- **Bytes.** `workspace.files.put` stores bytes under the space and their SHA-256. The reference carries hash, size, name and MIME type. The name and MIME type are display text only: previews sniff the bytes (`%PDF-`, PNG, JPEG, GIF, WebP, UTF-8 text), so HTML named `.pdf` shows as text and is never rendered. The web preview uses a blob URL with the sniffed type. **Photos** can store the same bytes by hash, and Drive finds them in the cache without fetching. Drive never writes Photos' documents.
- **Hash verification.** The shared adapter checks a received blob's SHA-256 before caching it (`asset_saved`). Drive checks again on every open, comparing the length and SHA-256 of the cached bytes with the revision's reference, and shows "Verified" or "The bytes that arrived did not match. Try again." SHA-256 uses WebCrypto where it exists and a portable implementation on Hermes. The portable implementation is tested against Node's `crypto`.
- **Folders.** Moving a folder into itself or one of its folders is refused. Two devices moving folders into each other offline can still make a loop. Every device cuts it at the entry with the smallest ID, which shows at the top level until moved (tested on the real SDK). An entry whose parent is missing also shows at the top level. Trashing a folder hides its contents without writing each child.
- **Removals.** Trash is the `trashed` field, so it can be restored and a concurrent edit cannot undo it. **Delete forever** (only from Trash) calls `removeDoc` on the entry and everything in it. A concurrent edit on another device revives it, and the screens show a dismissible "Restored: it was edited on another device while it was being deleted" message. Each removed name counts against the space's document budget for good, so the screens steer people to Trash.
- **Reads.** `readEntry` checks `hasDoc` first, because reading a missing name creates an empty local copy (tested).
- **Flushing.** Every action flushes before returning. There is no typing to throttle. `workspace.onEvent` is unsubscribed on unmount and the transfer manager detaches its listener.

## Availability and transfers

| State | Meaning | Actions |
| --- | --- | --- |
| **On this device** | The bytes are in this profile's cache | Preview, Save a copy |
| **Available from a connected device** | A linked device that reported holding the bytes is in `nearby` | Download, or open to download |
| **Transferring** | A request is out. Over 1 MiB it says "over a direct link" | — |
| **Unavailable** | Nobody connected holds the bytes, the holder is no longer linked, or the last request failed. The reason is shown | Retry |

- A device records itself in `holders` after importing or after a verified download, so the phone can later serve the Mac or a browser profile. The uploader always counts as a holder.
- Requests use `workspace.files.request`, which uses a personal space transfer up to 1 MiB and a direct 1:1 fetch above it. Drive waits 20 s (60 s for a direct transfer) and then shows "No answer from the device that holds this file". The SDK's `data_attachment_unavailable` reasons (`declined`, `peer_gone`, `timeout`, `evicted`, `hash_mismatch`) are explained in plain words. A late arrival still completes the download (tested: a request made while the Mac was away was delivered when it reconnected).
- **Keep on this device** writes the device's address in `keep`. While it is on, each new version and each conflicting version downloads as soon as a holder is connected. The shared cache has no eviction yet, so downloaded bytes stay either way. The toggle records intent and drives automatic downloads.
- **8 MiB limit.** Files are checked before reading, so a large video is never loaded. The message names the file and its size, for example: "“Holiday video.mov” is 9.0 MB. Drive keeps files up to 8 MB (8 MiB) so a transfer fits in memory on the phone. Split or compress it and try again." Sizes use 1024-based units throughout.

## Drive → other apps (`asset.selected`)

**Use in another app** publishes `{ v: 1, type: 'asset.selected', asset: { hash, size, mime, name, holder } }` with `workspace.publish`. `holder` is this device when it has the bytes, otherwise a device that reported holding them. A consumer requests the bytes with `workspace.files.request(holder, hash, size)` and waits for `asset_saved`. The event is in-process and transient.

**Read-only export (`shared/export.ts`).** Like Contacts' `export.ts`, it lets other apps list Drive files without writing or creating Drive documents (tested). `listDriveAssets(data, space, net, { accept? })` returns each file's current version as an `Asset` with its folder path, the devices that reported holding it and `claimedHere`, sorted by last edit. Trashed files and files in trashed folders are left out. `claimedHere` is a holder record, not proof. The shell's picker reads this device's cache before it says "On this device", then sets the holder with `driveAssetFor`.

**Picking from another app.** Mail, Slides and Sites call `pickAsset` from `@suite/workspace/pick`. The shell lists Drive files through this export in a picker over the open app and answers with `asset.picked` (see [Shared API](../../DEVELOPMENT.md#shared-api)). This replaces Mail's direct reads of `drive.entry.*`.

## Screens

**Web and macOS.** A file list with breadcrumbs, folder rows, availability badges, size and modified time. Drag files from Finder onto the screen, a folder row or a breadcrumb to import them there. Drag rows onto folders or breadcrumbs to move them. Rows have Rename (or double-click), Move (a folder picker) and Trash. A file's details panel has availability with Download/Retry, Keep on this device, Preview (PDF in an iframe, images, text), Save a copy, Use in another app, New version, the conflict box, metadata including holders and the SHA-256, and the version history with Open and Restore.

**iPhone.** A folder list with badges. Tap a folder to open it, tap a file for its screen, and touch and hold for Rename, Move or Trash. The file screen has availability with Download/Retry, a **Keep on this device** switch, Open, Rename, Move, Use in another app, Trash, the conflict box, metadata and history. **Open** shows images and text inline. PDFs and other types are written to a temporary file named by hash and opened in the iOS share sheet, which previews PDFs and offers viewers and **Save to Files**. **Import** lists files in the app's `Documents/Drive Import` folder (size checked before reading) and can also create a text file from typed text. React Native core has no document picker or PDF view, and Drive adds no dependencies (see [Integration needs](#integration-needs)).

**No personal space.** The web screen explains the situation and offers **Create workspace** with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices and never creates a space.

## Dependencies and permissions

No new packages. The screens use packages the clients already install: `react`, `react-native`, `lucide-react` (web), `lucide-react-native` with `react-native-svg` (iPhone), `react-native-fs` (iPhone, already a dependency of `clients/ios` for asset storage), plus `@suite/workspace` (including `@suite/workspace/files` for base64), `@suite/ui` and `@suite/contracts`. No new runtime permissions are requested. The iPhone import folder needs two Info.plist keys to be visible in the Files app (below).

## Integration needs

1. **Done** (integration session D). **iPhone Info.plist (clients/ios):** add `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` (both `true`) so `Documents/Drive Import` appears in Files → On My iPhone → Offline Suite. Without them the folder exists but people cannot put files in it.
2. **iPhone document picker (optional dependency):** `@react-native-documents/picker` (or `react-native-document-picker`) would let Import choose any file from Files or iCloud Drive directly. It needs `npm run ios:pods`.
3. **In-app PDF preview on iPhone (optional dependency):** `react-native-webview` or a small QuickLook native module would show PDFs inside Drive instead of through the share sheet.
4. **Mac app downloads:** **Done for downloads** (integration session D): the Swift host implements `WKDownloadDelegate` and saves to `~/Downloads` without overwriting, numbering a taken name such as `report 2.pdf`. **Still open:** the Mac page's CSP has `frame-src 'none'` and the host cancels subframe navigations, so a blob-URL PDF iframe will not load in the Mac app. That needs a host decision (allow `blob:` frames from the app origin). **Save a copy** on the web uses an `<a download>` on a blob URL. WKWebView ignores that unless the Swift host implements `WKDownloadDelegate` (or exposes a save panel bridge). PDF preview in an iframe with a blob URL also needs checking in the Mac app's WKWebView.
5. **Shared file cache:** `workspace.files` has no `has(hash)`, `delete(hash)` or eviction. Drive keeps a session-level "local" set and trusts its own `holders` claim, then verifies on open. It withdraws the claim if the bytes turn out to be missing. Delete forever does not free cached bytes. A `has` and a `delete` (reference-counted with Photos) would make availability exact and let **Keep on this device** turn off meaningfully. **Done** (integration session B): `workspace.files.has(hash)` checks the cache without reading the bytes and `workspace.files.evict(hash)` drops them from this device only, on web (OPFS), iPhone (react-native-fs), Mac (`engine.py` RPC with the same key check as read and write), the replicas and the fixture. Adopting them in this app is still to do. Reference counting with Photos is the apps' to do: evict only when neither app's records still want the bytes here.
6. **Large files over a direct session:** files over 1 MiB use `fetchAttachment` to the holder's 1:1 space. It works between Node replicas (3 MiB tested). On real devices the integration session should confirm the direct session exists before fetching, as DEVELOPMENT.md notes, and test a larger file between the Mac and iPhone separately.
7. **Document budget:** each folder and file is one SDK document, and removals keep their names. Large trees count against the space's document ceiling.

## Test results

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
- [ ] Apply integration needs 1 and 4, and decide on 2 and 3.
- [ ] Test a file over 1 MiB between the Mac and iPhone over a direct session.
- [ ] Concurrent renames of one entry are LWW: one name wins without a notice. Concurrent moves are LWW per entry too.
- [ ] Two files with the same name in one folder are allowed and shown side by side, as in Google Drive.
- [ ] No upload progress for large files, no multi-select, no search, no sorting options, and no folder upload (drag a folder imports nothing).
- [ ] The iPhone cannot add a new version of an existing file yet (web only).
- [ ] Very large trees read every entry on open. Fine for hundreds of files, untested beyond that.
