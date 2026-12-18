# Offline Maps

A map of a preloaded region with dropped pins, saved places, walking routes and opt-in live location. The base map is bundled with the app, so it draws with no tile or network requests. Pins and routes are separate documents in the personal space, so the Mac and iPhone share them, edit them offline and merge after reconnecting.

**First demo.** Both devices open the map without tile requests, a pin dropped on the phone appears on the Mac, and the pin survives a relaunch. This passes against the real SDK engine in Node and between two linked Chromium profiles on the dev server. It has **not** run on the Mac app, the iPhone simulator or physical devices yet (see [Test results](#test-results)).

## Layout

| Path | Contents |
| --- | --- |
| `shared/pack.ts` | Region pack format and decoder, projection, path data, nearest street |
| `shared/packs/sf-northeast.ts` | The bundled region pack (generated, about 490 KiB) |
| `shared/region.ts` | Packs in this build and the default pack |
| `shared/camera.ts` | Pan, zoom, fit, framing and scale bar |
| `shared/style.ts` | Colours, level of detail, street and place label placement, label hit testing |
| `shared/route.ts` | Local walking router: graph from the pack's streets and paths, A* search |
| `shared/schema.ts`, `shared/places.ts` | Document layout and portable operations for pins and routes |
| `shared/live.ts` | Live location packets, validation and the in-memory board with expiry |
| `shared/search.ts` | Local search over pack places, street names and saved places |
| `shared/plan.ts` | Selection, route ends and route planning shared by both screens |
| `shared/useMaps.ts` | React hooks for both screens: annotations, shared text, live location |
| `web/index.tsx`, `web/draw.ts`, `web/maps.css` | macOS and web screen. A canvas renderer with one `Path2D` per layer. CSS is scoped under `.maps` |
| `ios/index.tsx` | iPhone screen. `react-native-svg` base map, redrawn when a gesture ends and moved by a transform during it |
| `tools/build-pack.mjs` | Builds a region pack from OpenStreetMap (needs internet once, at build time) |
| `tests/map.test.ts` | Pack, projection, routing, labels, search and live-location logic |
| `tests/places.test.ts` | In-memory fixture tests of the documents |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/browser.mjs` | Two linked Chromium profiles on a running dev server |

## Run

```sh
npm run dev            # then open http://localhost:5173/?profile=maps-mac
npx tsx --test apps/maps/tests/*.test.ts
node apps/maps/tests/browser.mjs            # needs the dev server; SHOT=/tmp/maps sets a screenshot prefix
npm run typecheck
```

For a two-peer browser check by hand, link `?profile=maps-mac` and `?profile=maps-phone` through **Devices** first. The Mac app picks up the screen on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry` (the integration session runs both).

**Using it.** On Mac and web, drag to pan, scroll or pinch to zoom, double-click to zoom in and click to drop a pin, then choose **Save pin**. Drag a selected pin to move it. Click a labelled place to save it. **Directions** opens walking directions: choose the other end on the map, from a pin or from search. On iPhone, touch and hold to drop and save a pin, pinch to zoom, and use **Move** on a pin card to place it somewhere else. Arrow keys and +/− work when the map has focus.

## Region pack

The bundled pack covers northeast San Francisco (3.5 × 3.9 km: Financial District, Chinatown, North Beach, Union Square, Embarcadero). It holds water and coastline, parks, piers, about 11,000 building outlines, streets and paths in six classes, rail, and 2,700 named places. It is built from **OpenStreetMap data © OpenStreetMap contributors, available under the Open Database License (ODbL 1.0)**. The map shows this attribution, the pack name and its build date in the corner at all times.

Geometry is stored as Google polyline strings of integer deltas in half-metre units in a local projection, which keeps the pack small and fast to decode (about 7 ms in Node on an M-series Mac). Pins and routes use latitude and longitude, so they stay valid with another pack.

To build a different region, run the builder once with internet access. It caches raw responses in the system temp directory, so a rebuild needs no network.

```sh
node apps/maps/tools/build-pack.mjs --id my-town --name "My Town" --bbox south,west,north,east
```

Then import the new file in `shared/region.ts`. Keep regions to a few kilometres across: the whole pack is part of the app bundle, and the iPhone redraws visible layers as SVG. Sidewalks and crossings are left out because they duplicate streets. `--no-buildings` drops building outlines. `--endpoint` picks another Overpass server.

## Document schema (version 1)

`maps.place.<id>` is a dropped pin or saved place.

| Collection | Type | Contents |
| --- | --- | --- |
| `meta` | map | `v` (int), `pos` (text `"lat,lon"` with 6 decimals), `color`, `starred` (bool), `created`, `edited` (int ms), `by` (creating device address), `poi` (pack place ID, optional) |
| `title` | text | Name, collaborative |
| `note` | text | Note, collaborative |

`maps.route.<id>` is a route line.

| Collection | Type | Contents |
| --- | --- | --- |
| `meta` | map | `v`, `line` (text, encoded polyline at 1e-6°), `meters`, `mode` (`walk` or `line`), `color`, `created`, `edited`, `by`, `from`, `to` (place document names, optional) |
| `title` | text | Name, collaborative |

The position is one map value, so two offline moves of the same pin resolve to one whole position and never mix one device's latitude with the other's longitude. A route's line is also one value, replaced as a unit. A walking route across the region is a few kilobytes, well under the 32 KiB group snapshot limit (checked in `sync.test.ts`). Each pin and route is one document and counts against the 1024-document space ceiling shared by every app. Deleting uses `removeDoc`. When a concurrent edit revives a deleted pin or route, the screen says so. The web screen offers **Undo** after a delete, which recreates the pin under a new ID.

## Routing

`shared/route.ts` is a small local routing engine. It builds a walking graph from the pack's streets and paths, where ways meet at shared nodes. The builder keeps junction nodes exact and merges each street's pieces. Motorways and ways closed to pedestrians are left out. Because the pack drops sidewalks and crossings, plazas and park paths would otherwise be islands, so the graph adds a straight link from an island to the closest main-network street within 35 m. A route snaps both ends to the network (within 250 m) and runs A*. Building the graph takes about 30 ms once, and a 4 km route takes about 6 ms in Node. There are no one-way, traffic, closure, elevation or turn rules. Driving directions would need those and are not offered.

## Live location

Live location is off on every launch and is sent only while **Share live location** is on. Each update is an **ephemeral** `workspace.send` to linked devices that are currently nearby: `{ v: 1, app: 'maps', type: 'location', session, seq, lat, lon, acc, source }`, every 4 seconds, and `location.stop` when sharing ends, the screen closes or the iPhone goes to the background. Nothing is written to documents, and Maps registers no inbox policy, so nothing is held for a closed app. Receivers accept only linked devices, ignore out-of-order packets per session, use their own clock for age, fade a position after 15 s and drop it after 45 s.

On web, the position comes from `navigator.geolocation` when the browser grants it. In the Mac app, the same code gets positions from Core Location: the Swift host replaces `navigator.geolocation` with a bridge (see DEVELOPMENT.md, Mac host), because WKWebView on macOS has no public way to grant it. On iPhone, `ios/index.tsx` passes a `Locator` built on `@react-native-community/geolocation` (When In Use, high accuracy, 5 m distance filter), and permission is asked the first time live location starts. Watching stops when sharing ends or the screen closes. Core Location works without a network (GPS, and Wi-Fi positioning where the device has it cached). When permission is denied or no position arrives, the panel says so and the person clicks or taps the map to share a chosen spot, which is labelled as such on the other device. A chosen spot is replaced by the next device position while one is arriving.

## Test results

Run on December 18, 2026 on an Apple Silicon MacBook with the sibling SDK checkout.

| Test | Kind | Result |
| --- | --- | --- |
| `tests/map.test.ts` (14 tests) | Pure logic, no SDK | Pass. Pack layers and attribution, no network URLs in the pack or map code, geometry decode, projection error under 0.5 %, lossless position and line encoding, camera zoom about the cursor, a Ferry Building → Union Square walking route that stays on the network, nearest street, label overlap, search, live-location ordering and expiry, packet validation |
| `tests/places.test.ts` (5 tests) | In-memory fixture | Pass. Fields, rebased title edits, ordering, replicated removal, route storage, parser defaults |
| `tests/sync.test.ts` (5 tests) | **Real SDK replicas** (WebAssembly engine in Node) | Pass. **First demo:** a phone pin reaches the Mac and both durable replicas still list it after a restart. Offline rename on Mac plus move, recolour and note on phone all survive. Two offline moves resolve to one whole position. A walking route replicates under 32 KiB, and a removal reaches the other replica. Live location arrives as an ephemeral message and writes no documents |
| `tests/browser.mjs` | **Real SDK in Chromium**, two linked profiles on the dev server | Pass. **Zero requests of any kind** while opening the map, panning, zooming, dropping a pin and syncing it. The pin and its emoji note appear on the other profile and survive a reload. A saved walking route (Coffee meetup ← Ferry Building, 16 min · 1.3 km) reaches the other profile. A shared live spot appears on the other profile and disappears when sharing stops. No page errors |
| `npm run typecheck` | Type check of all apps | Pass |

**Not yet run:** the native Mac app (needs `npm run mac:ui`), the iPhone screen in the simulator or on a device (type-checked only, never rendered), the production build's offline cache, and any physical MacBook and iPhone pair. The iPhone gesture code (pan, pinch with transform-then-commit, long press, double tap) and its SVG rendering speed need checking on hardware.

**Integration session E (2026-12-18).** `npm run typecheck` passes, and `npx tsx --test apps/maps/tests/*.test.ts` passes **24/24** (pure logic and replicas; no `Locator`). The iPhone client compiles and links with the new native modules (Debug simulator build after `npm run ios:pods`, and `npm run ios:check` passes), Metro bundles the app (`npm run ios:bundle`), and that bundle launches to the launcher in the iPhone 17 simulator (iOS 26.5) under a throwaway bundle ID with every new TurboModule registered. No screen was opened in the simulator, and nothing was run on a physical iPhone. On the Mac, `npm run mac:smoke` checks that the page's geolocation is the host's bridge and that a `locationStop` round trip works, without asking for permission. No real position was read on either platform, and the permission prompts and the denied path are untested.

## Integration needs

- **Registry and builds.** Run `npm run ios:registry` and `npm run mac:ui` to include the screens. The iPhone screen uses `react-native-svg`, `lucide-react-native` and `@react-native-community/geolocation` 3.4.0, which the client links.
- **Bundle size.** The pack adds about 490 KiB of JavaScript to each client bundle. Check that the production web build's precache includes the Maps chunk, then confirm the map opens with the server stopped.
- **Device location.** **Done** (integration session E): `@react-native-community/geolocation` with `NSLocationWhenInUseUsageDescription` on iPhone, and the host's Core Location bridge with `NSLocationWhenInUseUsageDescription` and `NSLocationUsageDescription` in the Mac Info.plist. The chosen-spot fallback stays. **Open:** check a real position, the prompts and the denied path on the Mac and a physical iPhone.
- **No contract changes.** Maps adds no integration events and no inbox policy.

## Remaining gaps

- One bundled region. There is no in-app pack picker or pack import from Drive yet. Pins outside the region are kept and listed as "Outside this map".
- Pins and routes are personal. Sharing them with other people through a group space, or sending a pin to a contact, is not built.
- Walking routes only, and only within the pack. There is no turn-by-turn guidance.
- Saved places have no lists or labels beyond colour and star.
- There is no rotation, compass or offline place details beyond name and category.
