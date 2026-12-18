# Offline Slides

Decks of ordered slides with titles, text boxes, images, backgrounds and presenter notes. Slides has a full-screen audience view, a presenter view and a remote control. Each slide is its own replicated document in the personal space, and the deck's order is one key per slide. A presentation runs over ephemeral messages. The presenting device sends its current slide ID as state and as a heartbeat, and a remote (normally the iPhone) sends taps that name the slide it saw. Images are references to bytes in the hash-addressed file cache that Drive and Photos share. Slides shows them as missing, fetches them from a linked holder and verifies them before drawing.

**First demo.** The iPhone edits a title, then controls the Mac presentation. Reconnecting the remote restores the current position without replaying old taps.
- **Real SDK engine in Node:** passes.
- **Chromium, two linked browser profiles:** passes, with one profile playing the phone. The network break is not covered in Chromium.
- **Not run:** the native Mac app, an iPhone simulator and a physical iPhone. See [Test results](#test-results).

## Layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document names, IDs, slide geometry (1600 × 900 units), backgrounds, parsing, `composeSlides` (order with ties broken by ID), `Asset` and reference validation |
| `shared/deck.ts` | Portable operations: decks, add, move (`placement`), delete, restore and duplicate slides; text boxes; images; holder records; collaborative text with rebase (`editText`) |
| `shared/session.ts` | `DeckSession`: one open deck, current from `data_changed`, with serialized writes and throttled typing flushes. Framework free |
| `shared/remote.ts` | The presentation protocol as pure state machines: packet validation, `Presenter`, `Remote` |
| `shared/present.ts` | `PresenterLink` and `RemoteLink`: ephemeral sends, heartbeats, hellos and neighbour events over the injected workspace |
| `shared/assets.ts` | `AssetTracker` (checking, local, peer, transferring and missing states, fetch, timeout, verify), labelled example images, image import |
| `shared/cache.ts` | `SlideImageCache`: frees image bytes once no slide uses them, through Drive's shared rule (`apps/drive/shared/retention.ts`) |
| `shared/export.ts` | Read-only `slideCacheUse` for that rule |
| `shared/bytes.ts` | Re-exports SHA-256, image sniffing, CRC-32 and sizes from the shared `@suite/workspace/bytes`, plus a small PNG encoder |
| `shared/useSlides.ts` | React hooks for both screens (React only) |
| `web/index.tsx`, `web/slides.css` | macOS and web screen. CSS is scoped under `.slides-app` and `.sl-show` |
| `ios/index.tsx` | React Native iPhone screen |
| `tests/model.test.ts`, `tests/remote.test.ts` | Pure logic and in-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/cache.test.ts` | `files.has` availability and image eviction (fixture and real SDK replicas) |
| `tests/browser.mjs`, `tests/harness/` | Two linked browser profiles in Chromium against the running dev server |

## Run

```sh
npm run dev                                   # one shared server per checkout; do not start a second
npx tsx --test apps/slides/tests/*.test.ts
npm run typecheck
node apps/slides/tests/browser.mjs            # needs the dev server; SHOTS=/tmp/slides saves screenshots
```

**Two-profile browser check.**
1. Open `http://localhost:5173/?profile=slides-a` and `?profile=slides-b`.
2. Link the two profiles from **Devices**.
3. Open **Slides** in both.
4. In A, choose **Present**. In B, choose **Remote**, then **Next**.

The dev server running in this checkout does not list Slides yet: its shell shows "This app is planned", as it did for Photos. The browser test therefore mounts the same screen through `tests/harness/index.html` at `/@fs/<repo>/apps/slides/tests/harness/index.html?profile=…`. The Mac app picks up the module on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry`.

**Web and macOS controls.**
- **Editing:** **+ Slide** adds a slide after the current one.
- **Reordering:** drag thumbnails, or use the ↑ ↓ arrows on a thumbnail.
- **Text boxes:** drag a box by its top grip and resize it from the corner. Images move the same way.
- **Presenting:** **Present** opens the full-screen audience view. Use → / Space / PageDown for next, ← / PageUp for previous, Home / End, V to switch to the presenter view (notes, next slide, clock, remote status) and Esc to exit. A click advances the slide.
- **Remote:** **Remote** turns this window into a remote for a presentation on another device.

**iPhone controls.**
- **Remote:** **Use as remote** on the home screen.
- **Editing:** a deck lists its slides with ↑ ↓ to reorder. Tap a slide to edit its title, text boxes, notes, background and images.
- **Presenting:** **Present** opens a full-screen presentation. Tap the right two thirds for next and the left third for previous. A Mac can be the remote for it.

## Document schema (version 1)

Every name comes from `documentId('slides', kind, id)`. IDs are millisecond time plus random base 36, because Hermes has no `crypto.randomUUID`.

| Document | Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- | --- |
| `slides.deck.<deck>` | `meta` | map | `v` (1), `created`, `edited` (int ms), `trashed` (bool) | LWW per key |
| | `title` | text | Deck title | Merges by character |
| | `order` | map | `<slideId>` → `orderBetween` key | **One key per slide**, so different moves both survive and a shared move is LWW |
| `slides.slide.<deck>.<slide>` | `meta` | map | `v`, `deck`, `created`, `deleted` (bool), `bg` | LWW per key |
| | `title`, `notes` | text | Slide title and presenter notes | Merges by character |
| | `box`, `box_made`, `box_del` | map | `<boxId>` → `"x,y,w,h"`, created, tombstone | A move is one value. Deleting writes a tombstone |
| | `b.<boxId>` | text | One text box | Merges by character |
| | `img` | map | `<imageId>` → attachment `{hash, size, name, mime}` | Bytes never enter the document |
| | `img_pos`, `img_made`, `img_del` | map | Position, created, tombstone | As for boxes |
| | `holders` | map | `<hash>@<address>` → int ms | One key per device and hash |

- **Each slide is stored independently.** Typing on one slide never touches another slide or the deck.
- **Slide limits.** Text caps are title 200, text box 1000 and notes 4000 characters. A slide holds up to 8 boxes and 6 images. A slide past 24 KiB (`docSize`) shows a warning, because group snapshots over 32 KiB do not replicate.
- **Order.** Slides sort by `(key, slide ID)`. A slide whose key has not arrived yet goes last. A key whose slide document has not arrived counts as "waiting for N slides". When two devices pick the same key offline, `placement` renumbers the keys in display order, so a later move still lands where it was dropped (tested).
- **Deletion.** Deleting sets `meta.deleted` on the slide and leaves its order key. It does not use `removeDoc`.
  - A concurrent move or edit on another device cannot bring the slide back. Those edits are kept on the deleted slide.
  - **Restore** is in the rail (web) and at the foot of the deck (iPhone).
  - Decks use `trashed` in the same way.
- **Reads** check `hasDoc` first, so nothing creates empty local copies (tested).
- **Flushing.** Each structural action (add, move, delete, box or image change, background) flushes before it returns. Typing flushes:
  - on a 450 ms throttle;
  - on blur;
  - on web `visibilitychange`/`pagehide`;
  - when the iPhone app leaves `active`, or the slide editor closes;
  - when the deck closes.

## Presentation and remote

All packets are `{ v: 1, app: 'slides', type, … }`, under 4 KiB, sent with `workspace.send(peer, json, true)` to linked devices only. Received packets are validated (`parsePacket`) and accepted only from linked devices other than this one. **No packet contains presenter notes.** A remote reads notes from its own copy of the deck. The audience view's `SlideView` takes no notes at all (tested in Node and Chromium).

| Packet | From → to | Contents |
| --- | --- | --- |
| `present.state` | Presenter → every linked device, on change and every 1.5 s | `session`, `deck`, `slide` (ID), `index`, `count`, `seq`, `ended`, `acks` (remote ID → last processed command number) |
| `remote.hello` | Remote → linked devices | `remote` ID. Sent on start, on reconnect and while not synced |
| `remote.command` | Remote → presenter | `session`, `remote`, `n` (counts up), `base` (`seq` it saw), `op` (`next`/`prev`/`goto`), `from` (slide it showed), `to` |

**Rules.**
- **The presenter owns the position.** Every state carries the whole position, so a missed state is corrected by the next heartbeat (tested by dropping a broadcast). A late, older state is ignored (`seq`).
- **Taps name the slide they were made from.** `next from s2` applies only while the presenter shows `s2`. If the Mac's own arrow key got there first, the tap is dropped rather than advancing twice. Repeated packets (`n` ≤ last) change nothing. Absolute `goto` targets are idempotent.
- **No replay.** Ephemeral sends go once over a live link and are never queued. A remote that loses its link refuses taps and says "Reconnecting… taps are paused". It loses the link when a send fails, on `neighbor_lost` for the presenter, or after 5 s of silence.
  - On reconnecting, the remote sends a hello. Until the answering state arrives it may not send.
  - The presenter records its `seq` at each hello and refuses any command made from an older state.
  - The test keeps a tap made just before the break and delivers it after reconnect. It is refused, and the remote shows the Mac's current slide.
- **Feedback.** A remote shows its own tap at once. The presenter's `acks` confirm it. An unanswered tap gives way to the presenter's state after 2 s.
- **Unknown remotes.** A remote whose hello was lost is registered by its first command. That command is refused, so at most one tap is lost.
- **Deck edits while presenting** update the presenter's order. If the current slide is deleted, the slide now at its place is shown.
- **The presentation is live only.** Ending or closing it sends `ended`, and remotes return to "Looking for a presentation". Nothing about it is stored, so after a restart a remote finds nothing (tested).

## Images: Drive, Photos and other sources

Slides consumes the contract's `Asset` (`hash`, `size`, `mime`, `name`, `holder`). It validates the asset with `parseAsset`: images only, at most 8 MiB, a holder required. It stores the attachment reference and a `holders` key in its **own** slide document. Slides never reads or writes Drive's or Photos' documents. Bytes live in `workspace.files`, the same hash-addressed cache Drive and Photos use, so an image Drive already fetched is local here too.

**Ways to add an image.** None of them depends on another app being mounted.
- **Both: Choose from Drive/Photos.** Calls `pickAsset(w, { accept: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], title: 'Insert an image' })` from `@suite/workspace/pick`. The shell opens its Drive and Photos picker over Slides (a dialog on web and Mac, a sheet on iPhone), and the deck stays open underneath. The chosen asset goes through `session.insertImage` on the slide that was selected when the picker opened. The picker only lists accepted image types.
- **Web and macOS:** **Image from file** (PNG, JPEG, GIF or WebP up to 8 MiB). The type is sniffed from the bytes. The file is stored with `files.put` and the slide records the reference.
- **iPhone:** **Image from Files** lists images in `Documents/Slides Import` (Files → On My iPhone → Offline Suite → Slides Import), the same pattern Drive uses, because the client has no document picker. Size is checked before the file is read.
- **Both, labelled example records:** **Example image (sample)** generates a deterministic 160 × 90 PNG named "Example image (sample) – …". This keeps previews working until Drive and Photos hand over real assets.
- **`asset.selected` inbox:** while Slides is open, an `asset.selected` event shows a banner offering "Insert on this slide". The event is transient and the shell mounts one app at a time, so this rarely fires in practice. See integration need 1.

**States** (`AssetTracker`, shown on the slide and in thumbnails):

| State | Meaning |
| --- | --- |
| Checking this device | The cache is being read |
| On this device · verified | Cached bytes match the reference's length and SHA-256 and sniff as an image |
| Not on this device · available from … | A linked holder is nearby. **Download**, and fetched automatically from nearby holders |
| Receiving from … / Waiting for … | A request is out. Its holder may be away; the SDK completes it on reconnect |
| Missing: … | Reasons: no linked holder, holder away, declined/evicted, timeout, disconnected, bytes did not match, not an image, request refused. **Retry** |

- **Availability.** The tracker asks the cache with `workspace.files.has` first, so a missing image shows as missing without reading anything. Present bytes are then read and verified before they count as local. A read that finds the bytes gone (evicted since) turns the image back to missing and fetches it again.
- **Verification.** Bytes are verified on every read, using WebCrypto where it exists and the pure-TypeScript SHA-256 on Hermes (tested with `crypto.subtle` removed).
- **Holders.** After a verified download, the device records itself in `holders`, so it can serve other devices while the original holder is away.
- **Display.** The web uses a blob URL with the sniffed type. The iPhone writes the verified bytes to `Caches/slides-view/<hash>.img`.
- **Unsafe content.** The replicated name and MIME type are display text only. Non-image bytes are never shown.
- **Freeing bytes.** Slides has no "Keep on this device": every image on a slide is wanted on every device. `SlideImageCache` (mounted with the deck list while Slides is open) remembers which hashes each slide document shows. When an image is removed from a slide, or a slide or deck document is removed for good (`deleteDeckForever`, not offered by the screens yet, or a removal from another device), the hashes that disappeared go through Drive's shared rule (`apps/drive/shared/retention.ts`). Bytes are evicted only if no slide in any deck still shows them, Drive, Photos, Mail and Sites do not want them here, and either nothing points at the hash any more or another linked device holds it. This device's holder records for the hash are then withdrawn. **Deleted slides are restorable, so their images stay referenced, and so do the images of trashed decks.** Slides answers the rule with `slideCacheUse` (`shared/export.ts`). An image removed while Slides was closed is found at the next start through this device's leftover holder record on that slide. A slide document removed while Slides was closed is not found.

## Dependencies and permissions

No new packages. Slides uses what the clients already install:
- **Web:** `react`, `lucide-react`.
- **iPhone:** `react-native`, `lucide-react-native` (with `react-native-svg`), `react-native-fs`.
- **Workspace packages:** `@suite/workspace` (including `@suite/workspace/files` for base64), `@suite/ui` and `@suite/contracts`.

No runtime permissions are requested. The iPhone import folder needs the same Info.plist keys Drive asked for (below).

## Integration needs and contract requests

1. ~~**A request/response `asset.pick` contract.**~~ **Done** (integration session C): `pickAsset` from `@suite/workspace/pick`, answered by the shell with `asset.picked` (a separate type, so the `asset.selected` banner does not also offer a picked image). **Choose from Drive/Photos** is wired on both screens. Verified in Chromium with `tests/picker.mjs` against the dev server: the Drive tab listed only Logo.png (Notes.txt filtered out), Beach.png from Photos was inserted on the slide, and no "shared from another app" banner appeared. The iPhone button is type-checked only.
2. **Done** (integration session D): **iPhone Info.plist** (`clients/ios`): `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` set to `true`, so `Documents/Slides Import` is visible in the Files app. This is the same request as Drive's. A document or photo-library picker (`@react-native-documents/picker`, `react-native-image-picker`) would replace the folder.
3. **Shell listing.** **Done for the dev server and iPhone** (integration session D): the dev server now watches `apps/`, so new entry points appear without a restart (restart once to pick up the change), and the iOS registry and a simulator build include Slides. `npm run mac:ui` is still pending because the Mac app was running. Then run `npm run mac:ui` and `npm run ios:registry` with an iOS build. After that, run the first demo on a MacBook and a physical iPhone with the router uplink cut, and record the result here.
4. **Mac full screen.** **Done** (integration session D): the Swift host sets `isElementFullscreenEnabled`. `npm run mac:smoke` checks `document.fullscreenEnabled`, but nobody has yet watched an audience view go full screen. The audience view calls `requestFullscreen` and falls back to a fixed overlay covering the window. Check that WKWebView allows element full screen (`WKPreferences.isElementFullscreenEnabled`). Otherwise the Swift host should offer a native full-screen toggle.
5. **Message routing.** Slides packets arrive as `message_received` like every app's. Slides ignores anything that is not a valid `{ app: 'slides' }` packet. Chat and other listeners must likewise ignore messages without their own app tag. A shared routing helper in `@suite/workspace` would make this explicit, as Canvas also asked.
6. **Live link list.** State is sent to every linked device, and devices without a live link refuse at once. If the workspace exposed which devices have a live session (`nearby` is discovery), the heartbeat could go only to those.
7. ~~**Shared file cache.**~~ **Done:** `workspace.files.has` and `workspace.files.evict` (integration session B) are adopted. Availability asks `has` first, and images no slide uses are evicted under the cross-app rule in Drive's `shared/retention.ts`. **Open for the integration session:** move that rule to `@suite/workspace`, and decide whether the screens offer "Delete forever" for trashed decks (`deleteDeckForever` exists and is tested).

## Test results

### Cache adoption (2026-12-18)

Suite commit `0fe4a8b` plus uncommitted work from parallel sessions, SDK checkout `11afca84`, Node 24.18.1, macOS on Apple Silicon. Drive, Photos and Slides tests together: **83/83 pass**, three consecutive runs. Slides' share: model 9/9, remote 8/8, sync 8/8 and the new `tests/cache.test.ts` 4/4. `npm run typecheck` exits 0, and the tests type-check with a temporary config extending the root one.

`tests/cache.test.ts`:
- **Fixture:** a missing image is known from `has` with no read. A present one is read once and verified. Bytes evicted behind the tracker's back turn it to missing on the next read.
- **Fixture:** one image on two slides of one deck and a slide of another. Removing it from one slide keeps the bytes. A deleted (restorable) slide and a trashed deck keep them. Deleting the trashed deck forever still keeps them for the deleted slide. Removing the image from that slide frees them and withdraws the holder records.
- **Fixture:** removals made with no cache running are freed at the next start, except the image whose bytes are also a Drive file this device holds alone (last copy).
- **Real SDK replicas:** the phone fetches a Mac image and records itself. Removing the image on the Mac frees the bytes on both devices and both holder records go.
- The existing tracker test's fake file service now includes `has`.

**Not run:** `useDecks` mounting `SlideImageCache` is type-checked only. No browser, Mac app, simulator or iPhone run. The iPhone display cache (`Caches/slides-view`) is not evicted with the bytes.

### Earlier runs

Run on 2026-12-18 on macOS (Apple Silicon), Node 24.18.1. Suite commit `811f130`, plus uncommitted work from parallel sessions. SDK checkout `11afca84`.

### In-memory fixture and pure logic

`createTestWorkspace` (one device, no networking, merging or persistence) and simulated clocks. **17/17 pass** (9 in `tests/model.test.ts`, 8 in `tests/remote.test.ts`).
- SHA-256 matches Node at block-boundary lengths. The example PNG is deterministic, its chunk CRCs are correct, and its IDAT inflates with Node's zlib, including a multi-block image. Verification also works with `crypto.subtle` removed (Hermes path).
- Geometry clamping and image fitting. `Asset` validation (MIME, hash, size, holder) and stored-reference cleaning (`../` and control characters in names).
- Order keys:
  - A new key between neighbours.
  - Renumbering after a key collision lands the move exactly.
  - `composeSlides` ties break by ID, unkeyed slides go last, deleted slides are hidden, and missing documents are counted.
- Text rebase past a concurrent edit (with emoji), and the cap.
- `DeckSession`:
  - Create, add, move, duplicate, delete and restore.
  - One throttled flush per burst of typing.
  - Notes and box text reopen.
  - Trash.
  - Reading an unknown deck creates no documents.
- Boxes and images:
  - Example and imported images are local and verified.
  - Non-images are refused.
  - Bytes that do not match their hash show as missing. An unlinked holder counts as no holder.
  - The tracker survives a StrictMode-style start, close and start.
- Protocol:
  - **Packets:** 17 kinds of malformed packet are rejected. State contains no notes and stays under 1 KiB with at most 8 acks.
  - **Taps:** next, prev and goto apply. Duplicates change nothing. Two quick taps both count. A tap for a slide the presenter already left is dropped.
  - **Missed packets:** a missed state is corrected by the next one and an old state is ignored. An unanswered tap expires.
  - **Reconnect:** a tap made before a break is refused after the hello and the position is restored. A remote without a hello loses only its first tap. A restarted remote starts over.
  - **Deck changes and endings:** deck edits during a presentation are applied. A second presenter takes over only when the first is out of reach. Ending a presentation is handled.

### Real SDK in Node

`createReplicas`: the engine's WebAssembly build behind real `Workspace`s and the real `Files` adapter, with two replicas (`mac`, `phone`) linked into one personal space over in-memory links. Presentation packets are real ephemeral messages and images are real attachment transfers. **8/8 pass** in `tests/sync.test.ts`. The whole suite (25 tests) passed in each of 3 consecutive runs, plus earlier runs while it was being built.
- **First demo.**
  - The phone edits slide 2's title and the Mac's deck shows it.
  - The Mac presents. The phone's remote joins by itself and taps next. The Mac moves to slide 2 and shows the edited title. A second tap moves it to slide 3, and the phone follows.
  - The Mac's own key moves the phone.
  - Ending the presentation releases the remote.
- **Reconnect without replay.**
  - One tap is held back as the phone goes offline.
  - Three taps while offline are refused at once, and the Mac moves on to slide 5 by itself. Nothing arrives from the phone.
  - On reconnect the remote rejoins and shows slide 5. The held tap, delivered late, is refused as stale and the Mac stays on slide 5. A new tap then moves it to slide 6.
- **Lost state packets:** one broadcast is dropped, and the next heartbeat corrects the phone.
- **Concurrent offline edits to one slide.** The Mac changes the title to "Top risks" and adds notes. The phone appends " 🌊 2027" to the title and extends the body. After reconnect both hold "Top risks 🌊 2027", the notes and "Supply chain delays".
- **Reorder conflicts.**
  - The Mac moves D to the front while the phone moves A to the end. Both survive: D B C E A.
  - Both devices move C to different places. One wins, C appears once, and both devices show the same order.
  - Both devices insert a slide at the same place. Both survive in one order, and a move next to the tied pair lands exactly.
  - The Mac deletes E while the phone edits and moves it. E stays deleted, and the phone's edit is kept on the deleted slide.
- **Images, missing → receive → verify.**
  - The Mac places an example image. The phone shows "not on this device, available from the Mac" with an empty cache.
  - On request the phone receives the bytes. They equal the PNG and their SHA-256 matches the reference.
  - The phone records itself as a holder and the Mac sees it.
  - With the Mac offline, a fresh tracker on the phone reads the verified copy.
- **Holder away:** the image shows "missing: holder away" and arrives by itself when the Mac reconnects.
- **Durable restart of both replicas.** Restarted with the Mac away: the moved slide order, the emoji notes, the image reference and the phone's cached image persist. The presentation does not, so a new remote finds nothing.

### Real SDK in Chromium

`tests/browser.mjs`: headless Playwright against the dev server already running in this checkout, which this session did not start. Fresh durable profiles `slides-a` and `slides-b` were linked through the shell's Devices panel over the BroadcastChannel tab transport. Slides was mounted through `tests/harness/`, because the running shell does not list it. **Pass, 3 consecutive runs after the fixes below.**
- A builds a three-slide deck with a text box and notes. B sees it.
- B edits slide 2's title and A's thumbnail shows it.
- A adds the example image. B shows it, and the SHA-256 of B's displayed bytes equals A's.
- A presents. The audience view contains no notes. B's remote shows "Slide 1 of 3"; **Next** moves A to 2 / 3, and B shows slide 2 with its notes.
- A's arrow key moves B to slide 3. Esc ends the show and B returns to "Looking for a presentation".
- B reloads and shows the deck and its cached image from durable storage.
- No page or console errors.

Screenshots of the editor, the audience view and the remote were checked by eye. Tabs on one origin cannot be separated, so offline behaviour is covered only by the Node replicas.

Bugs found by the Chromium run and fixed:
- Memoised thumbnails did not re-render when image bytes became local. `ImageView` now subscribes to the tracker.
- The tracker and remote link did not survive a stop/start cycle.
- A CSS specificity issue on the editor title.
- Slide text took the shell's paragraph colour.
- Default image placement overlapped body text. New images now go to the right half.

### Typecheck

`npm run typecheck` (root `tsc --noEmit`) exits 0 with no errors, including other sessions' in-progress files at the time of the run. The tests and harness are outside the root include list. They were checked separately with a temporary config extending the root one (0 errors).

### Not run

- The native Mac app (WKWebView, element full screen).
- The iPhone simulator and a physical iPhone: the iPhone screen is type-checked only, and its import folder, `file://` image display, `Modal` presentation and tap zones are unverified.
- Bonjour/TCP and WebRTC Direct.
- Anything with the router uplink cut.
- Pure-JS SHA-256 speed on Hermes for multi-megabyte images.

## Remaining gaps

- [ ] Integration needs 1–4 above, then the first demo on a MacBook and a physical iPhone. Record the devices, builds and result here.
- [ ] **Caret after remote edits.** A remote edit to a field that is focused replaces its value, so the browser caret can jump to the end. Docs maps carets through remote changes; Slides does not yet.
- [ ] **iPhone editing.** The phone edits text boxes as a list of fields. It cannot drag or resize boxes or images; positions are edited on the Mac.
- [ ] **No rich text.** No bullets, fonts or alignment, no shapes, no slide transitions or animations, and no themes beyond five backgrounds.
- [ ] **Remote targeting.** One remote follows one presentation at a time. With two presenting devices it follows the first it hears until that one is out of reach. There is no picker.
- [ ] **Deleted slides** are kept, and restorable, for the life of the deck. Their documents count toward the SDK's 1024-name budget per space, as every slide does.
- [ ] **Cache eviction.** Images are freed only when no slide uses them. There is no "Keep on this device" toggle, because slides fetch their images automatically when a holder is nearby. Images of deleted slides and trashed decks stay until those are gone for good, which the screens do not offer yet.
