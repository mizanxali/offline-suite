# Offline Slides

Decks of ordered slides with titles, text boxes, images, backgrounds and presenter notes, with a full-screen audience view, a presenter view and a remote control. Each slide is its own replicated document in the personal space, and the deck's order is one key per slide. A presentation runs over ephemeral messages: the presenting device sends its current slide ID as state and as a heartbeat, and a remote (normally the iPhone) sends taps that name the slide it saw. Images are references to bytes in the hash-addressed file cache that Drive and Photos share. Slides shows them as missing, fetches them from a linked holder and verifies them before drawing.

For example, the iPhone edits a slide's title, then controls the Mac's presentation. If the remote loses its connection, reconnecting restores the current position without replaying old taps.

## Features

- Decks with slides, titles, up to 8 text boxes and 6 images per slide, five backgrounds and presenter notes. Titles, text boxes and notes merge character by character.
- Reorder slides by dragging or with arrows, duplicate, delete and restore slides, and trash decks.
- **Present** opens a full-screen audience view, with a presenter view showing notes, the next slide, a clock and the remote's status. Notes never reach the audience view or the network.
- **Remote** turns another device into a remote. Taps that arrive late are refused rather than replayed.
- Images from Drive or Photos through the shell's picker, from a file, or a generated example image. Images that are not on this device are fetched and verified automatically.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=slides-a and ?profile=slides-b
```

1. Link the two profiles from **Devices**.
2. Open **Slides** in both.
3. In A, choose **Present**. In B, choose **Remote**, then **Next**.

**Web and macOS.**

- **Editing:** **+ Slide** adds a slide after the current one.
- **Reordering:** drag thumbnails, or use the ↑ ↓ arrows on a thumbnail.
- **Text boxes:** drag a box by its top grip and resize it from the corner. Images move the same way.
- **Presenting:** **Present** opens the full-screen audience view. Use → / Space / PageDown for next, ← / PageUp for previous, Home / End, V to switch to the presenter view and Esc to exit. A click advances the slide.
- **Remote:** **Remote** turns this window into a remote for a presentation on another device.

**iPhone.**

- **Remote:** **Use as remote** on the home screen.
- **Editing:** a deck lists its slides with ↑ ↓ to reorder. Tap a slide to edit its title, text boxes, notes, background and images.
- **Presenting:** **Present** opens a full-screen presentation. Tap the right two thirds for next and the left third for previous. A Mac can be the remote for it.

## Code layout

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
| `tests/cache.test.ts` | `files.has` availability and image eviction |
| `tests/browser.mjs`, `tests/harness/` | Two linked browser profiles in Chromium against the running dev server |

## Data model (schema version 1)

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
- **Slide limits.** Title 200, text box 1000 and notes 4000 characters. A slide holds up to 8 boxes and 6 images. A slide past 24 KiB (`docSize`) shows a warning, because group snapshots over 32 KiB do not replicate.
- **Order.** Slides sort by `(key, slide ID)`. A slide whose key has not arrived yet goes last. A key whose slide document has not arrived counts as "waiting for N slides". When two devices pick the same key offline, `placement` renumbers the keys in display order, so a later move still lands where it was dropped.
- **Deletion.** Deleting sets `meta.deleted` on the slide and leaves its order key. It does not use `removeDoc`, so a concurrent move or edit on another device cannot bring the slide back, and those edits are kept on the deleted slide. **Restore** is in the rail (web) and at the foot of the deck (iPhone). Decks use `trashed` in the same way.
- **Reads** check `hasDoc` first, so nothing creates empty local copies.
- **Flushing.** Each structural action (add, move, delete, box or image change, background) flushes before it returns. Typing flushes on a 450 ms throttle, on blur, on web `visibilitychange`/`pagehide`, when the iPhone app leaves `active` or the slide editor closes, and when the deck closes.

## Presentation and remote

All packets are `{ v: 1, app: 'slides', type, … }`, under 4 KiB, sent with `workspace.send(peer, json, true)` to linked devices only. Received packets are validated (`parsePacket`) and accepted only from linked devices other than this one. **No packet contains presenter notes.** A remote reads notes from its own copy of the deck. The audience view's `SlideView` takes no notes at all.

| Packet | From → to | Contents |
| --- | --- | --- |
| `present.state` | Presenter → every linked device, on change and every 1.5 s | `session`, `deck`, `slide` (ID), `index`, `count`, `seq`, `ended`, `acks` (remote ID → last processed command number) |
| `remote.hello` | Remote → linked devices | `remote` ID. Sent on start, on reconnect and while not synced |
| `remote.command` | Remote → presenter | `session`, `remote`, `n` (counts up), `base` (`seq` it saw), `op` (`next`/`prev`/`goto`), `from` (slide it showed), `to` |

- **The presenter owns the position.** Every state carries the whole position, so a missed state is corrected by the next heartbeat. A late, older state is ignored (`seq`).
- **Taps name the slide they were made from.** `next from s2` applies only while the presenter shows `s2`. If the Mac's own arrow key got there first, the tap is dropped rather than advancing twice. Repeated packets (`n` ≤ last) change nothing. Absolute `goto` targets are idempotent.
- **No replay.** Ephemeral sends go once over a live link and are never queued. A remote that loses its link refuses taps and says "Reconnecting… taps are paused". It loses the link when a send fails, on `neighbor_lost` for the presenter, or after 5 s of silence. On reconnecting, the remote sends a hello and may not send taps until the answering state arrives. The presenter records its `seq` at each hello and refuses any command made from an older state.
- **Feedback.** A remote shows its own tap at once. The presenter's `acks` confirm it. An unanswered tap gives way to the presenter's state after 2 s.
- **Unknown remotes.** A remote whose hello was lost is registered by its first command. That command is refused, so at most one tap is lost.
- **Deck edits while presenting** update the presenter's order. If the current slide is deleted, the slide now at its place is shown.
- **The presentation is live only.** Ending or closing it sends `ended`, and remotes return to "Looking for a presentation". Nothing about it is stored, so after a restart a remote finds nothing.
- **Mac full screen.** The Mac app enables element full screen for the audience view. Where full screen is refused, the audience view falls back to a fixed overlay covering the window.

## Images

Slides consumes the contract's `Asset` (`hash`, `size`, `mime`, `name`, `holder`). It validates the asset with `parseAsset` (images only, at most 8 MiB, a holder required) and stores the attachment reference and a `holders` key in its **own** slide document. Slides never reads or writes Drive's or Photos' documents. Bytes live in `workspace.files`, the same hash-addressed cache Drive and Photos use, so an image Drive already fetched is local here too.

**Ways to add an image:**

- **Choose from Drive/Photos** (both screens) calls `pickAsset(w, { accept: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], title: 'Insert an image' })` from `@suite/workspace/pick`. The shell opens its Drive and Photos picker over Slides (a dialog on web and Mac, a sheet on iPhone), and the deck stays open underneath. The chosen asset goes onto the slide that was selected when the picker opened.
- **Image from file** (web and macOS): PNG, JPEG, GIF or WebP up to 8 MiB. The type is sniffed from the bytes. The file is stored with `files.put` and the slide records the reference.
- **Image from Files** (iPhone) lists images in `Documents/Slides Import` (Files → On My iPhone → Offline Suite → Slides Import). Size is checked before the file is read.
- **Example image (sample)** (both) generates a deterministic 160 × 90 PNG labelled as an example.
- **`asset.selected`:** while Slides is open, an `asset.selected` event shows a banner offering "Insert on this slide".

**States** (`AssetTracker`, shown on the slide and in thumbnails):

| State | Meaning |
| --- | --- |
| Checking this device | The cache is being read |
| On this device · verified | Cached bytes match the reference's length and SHA-256 and sniff as an image |
| Not on this device · available from … | A linked holder is nearby. **Download**, and fetched automatically from nearby holders |
| Receiving from … / Waiting for … | A request is out. Its holder may be away; the SDK completes it on reconnect |
| Missing: … | Reasons: no linked holder, holder away, declined/evicted, timeout, disconnected, bytes did not match, not an image, request refused. **Retry** |

- **Availability.** The tracker asks the cache with `workspace.files.has` first, so a missing image shows as missing without reading anything. Present bytes are then read and verified before they count as local. A read that finds the bytes gone turns the image back to missing and fetches it again.
- **Verification.** Bytes are verified on every read, using WebCrypto where it exists and the pure-TypeScript SHA-256 on Hermes.
- **Holders.** After a verified download, the device records itself in `holders`, so it can serve other devices while the original holder is away.
- **Display.** The web uses a blob URL with the sniffed type. The iPhone writes the verified bytes to `Caches/slides-view/<hash>.img`.
- **Unsafe content.** The replicated name and MIME type are display text only. Non-image bytes are never shown.
- **Freeing bytes.** Slides has no "Keep on this device": every image on a slide is wanted on every device. `SlideImageCache` (running while Slides is open) remembers which hashes each slide document shows. When an image is removed from a slide, or a slide or deck document is removed for good, the hashes that disappeared go through [Drive's shared rule](../drive/README.md#cache-eviction-and-other-apps). Bytes are evicted only if no slide in any deck still shows them, Drive, Photos, Mail and Sites do not want them here, and either nothing points at the hash any more or another linked device holds it. This device's holder records for the hash are then withdrawn. Deleted slides are restorable, so their images stay referenced, and so do the images of trashed decks. An image removed while Slides was closed is found at the next start through this device's leftover holder record on that slide.

## Dependencies and permissions

No extra packages. Web uses `react` and `lucide-react`. iPhone uses `react-native`, `lucide-react-native` (with `react-native-svg`) and `react-native-fs`. Both use `@suite/workspace`, `@suite/ui` and `@suite/contracts`. No runtime permissions are needed. `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` in the iPhone Info.plist make the import folder visible in the Files app.

## Known limitations

- **Caret after remote edits.** A remote edit to a focused field replaces its value, so the browser caret can jump to the end. Docs maps carets through remote changes, and Slides does not yet.
- **iPhone editing.** The phone edits text boxes as a list of fields. It cannot drag or resize boxes or images, so positions are edited on the Mac. The iPhone imports images from a folder rather than the Files or photo pickers, which the client now has.
- **No rich text.** No bullets, fonts or alignment, no shapes, no slide transitions or animations, and no themes beyond five backgrounds.
- **Remote targeting.** One remote follows one presentation at a time. With two presenting devices it follows the first it hears until that one is out of reach. There is no picker.
- State is sent to every linked device, because the SDK has no reliable "live session" signal to narrow it to devices in reach.
- **Deleted slides** are kept, and restorable, for the life of the deck. Their documents count toward the SDK's 1024-name budget per space, as every slide does.
- **Cache.** Images of deleted slides and trashed decks stay until those are gone for good. `deleteDeckForever` exists and is tested, but the screens do not offer it yet. A slide document removed while Slides was closed is not noticed, and the iPhone's display cache is not evicted with the bytes.

## Tests

```sh
npx tsx --test apps/slides/tests/*.test.ts
node apps/slides/tests/browser.mjs            # needs npm run dev; SHOTS=/tmp/slides saves screenshots
npm run typecheck
```

**Pure logic and in-memory fixture** (`tests/model.test.ts`, `tests/remote.test.ts`, with simulated clocks):

- SHA-256 matches Node at block-boundary lengths, also with `crypto.subtle` removed. The example PNG is deterministic and valid.
- Geometry clamping, image fitting, `Asset` validation and cleaning of stored references.
- Order keys, renumbering after a collision, and `composeSlides` ordering.
- Text rebase past a concurrent edit, with emoji.
- `DeckSession`: create, add, move, duplicate, delete, restore, trash, one throttled flush per burst of typing, and no documents created by reading an unknown deck.
- Images: local and verified, non-images refused, mismatched bytes shown as missing.
- Protocol: 17 kinds of malformed packet rejected, no notes in state, duplicate and stale taps dropped, missed states corrected, a tap made before a break refused after reconnecting, deck edits during a presentation, and a second presenter taking over only when the first is out of reach.

**Real SDK in Node** (`tests/sync.test.ts`, with real ephemeral messages and real attachment transfers):

- The phone edits slide 2's title and the Mac shows it. The Mac presents, the phone's remote joins and taps next twice, the Mac's own key moves the phone, and ending the presentation releases the remote.
- One tap is held back as the phone goes offline, taps while offline are refused at once, and the Mac moves on by itself. On reconnect the remote shows the Mac's slide, the held tap is refused as stale, and a new tap works.
- A dropped broadcast is corrected by the next heartbeat.
- Concurrent offline edits to one slide's title, notes and body all merge.
- Reorder conflicts: different moves both survive, the same slide moved twice appears once, inserts at the same place both survive, and a slide deleted on one device stays deleted while the other device's edit is kept on it.
- An image goes from missing to received and verified, the phone records itself as a holder, and with the Mac offline the phone reads its verified copy. An image whose holder is away arrives when the holder reconnects.
- A durable restart keeps the slide order, notes, image reference and cached image, but not the presentation.

**Cache** (`tests/cache.test.ts`): availability from `has` without reading bytes, one image used on several slides freed only when the last use goes, removals made while Slides was closed freed at the next start, and removing an image on the Mac freeing the bytes on both devices.

**Browser** (`tests/browser.mjs`, two linked Chromium profiles): A builds a deck and B sees it. B edits a title and A's thumbnail updates. A adds an image and B shows the same bytes. A presents with no notes in the audience view, B's **Next** moves A, A's arrow key moves B, and Esc ends the show. B reloads with the deck and cached image, with no page or console errors. The Drive and Photos picker is checked by `tests/picker.mjs` at the root.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** a deck created and renamed on the phone, with a second slide, appeared on the Mac. A title and the sample image added on the Mac appeared on the phone, and the full-screen presentation drew both.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the deck list and slide editor.

The app suite passed 29 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on a MacBook and a physical iPhone with the router's internet uplink cut.
- [ ] Watch the audience view go full screen in the Mac app.
- [ ] Open the iPhone screen on a device: the import folder, image display, the full-screen presentation and its tap zones, and **Choose from Drive/Photos**.
