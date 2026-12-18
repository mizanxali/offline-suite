# Offline Meet

One-to-one audio and video calls between devices on the same network, with no internet. The two devices ring, answer and exchange their WebRTC offer, answer and ICE candidates as SDK messages. The microphone and camera travel over a separate WebRTC peer connection set up with **no STUN or TURN servers**, so the devices reach each other through their local addresses. Calls support mute, camera on and off, camera switching and hang-up. Every call has an ID and a ring lifetime, so stale signaling can never ring later. Each device keeps its own call log.

**First demo status.** The brief's demo is a live call between a Mac and an iPhone. Both native clients are built with media support and installed, but **no call has been made on either device yet**:

- **Web client:** passes in Chromium. Two linked browser profiles make a real WebRTC video call with fake camera and mic devices, using real SDK signaling. Audio and video flow both ways, mute and camera-off show on the other side, and hang-up closes both connections and stops every track.
- **Mac app:** the host grants the bundled page camera and microphone access and has the usage strings. `npm run mac:smoke` confirms the page is a secure context with capture available and that WebRTC connects under the page's CSP with no ICE servers. No real capture or call has been run.
- **iPhone:** links `react-native-webrtc` 155.0.2. A Release build was installed on an iPhone 16 on 2026-12-18 and contains Meet and `WebRTC.framework`. Not launched or tested.

## Layout

| Path | Contents |
| --- | --- |
| `shared/protocol.ts` | Signaling packets (`meet.ring`, `accept`, `decline`, `cancel`, `offer`, `answer`, `ice`, `state`, `hangup`), validation, ring expiry, call IDs, crossed-call rule, inbox opt-in |
| `shared/media.ts` | `MediaSession` interface and `createRtcSession`: capture plus one `RTCPeerConnection`, written against the standard WebRTC API so the browser, WKWebView and `react-native-webrtc` share it. Media error messages. `unavailableSession` for clients without media |
| `shared/calls.ts` | `CallManager`: the framework-free call state machine used by both screens and the Node tests |
| `shared/schema.ts` | Device-local call log (`meet.local`), records, outcome labels |
| `shared/useMeet.ts` | React hooks and labels (React only) |
| `web/index.tsx`, `web/meet.css`, `web/tone.ts` | macOS and web screen. Ring tones are synthesized with Web Audio. CSS is scoped under `.meet-app` |
| `ios/index.tsx`, `ios/rtc.ts` | React Native screen. `rtc.ts` adapts `react-native-webrtc` to the shared session |
| `tests/meet.test.ts` | Pure logic and the call log on the in-memory fixture |
| `tests/sync.test.ts` | Call flows over the real SDK engine (replicas), with fake media |
| `tests/fake.ts` | `FakeMedia`: a stand-in session for Node, which has no WebRTC |
| `tests/browser.mjs` | Real WebRTC call between two Chromium profiles on the dev server |
| `clients/shared/rings.ts` (shell) | `RingWatcher`, `RingNotices` and `useIncomingRing`: the shell's banner and iPhone notification for rings while Meet is closed |

## Run

```sh
npm run dev      # shared server; open http://localhost:5173/?profile=meet-a and ?profile=meet-b
npx tsx --test apps/meet/tests/*.test.ts
node apps/meet/tests/browser.mjs            # needs the dev server; SHOT=/tmp/meet saves screenshots
npm run typecheck
```

**Calling in the browser.** Link the two profiles (Devices → Create link code / Join), open Meet in both, and use the phone or video icon next to the other device under **My devices**. To call another person, choose **Choose from Contacts** or paste their address from **Your call address** into **Call an address**. The browser asks for camera and microphone access on the first call. `localhost` counts as a secure page. A plain-HTTP LAN address does not, and there Meet says the window has no camera or microphone access.

## How it works

### Signaling

```text
caller                              callee
ring (ephemeral, every 3 s) ──────▶ rings until accept, decline, cancel, its deadline or 10 s of silence
                            ◀────── accept {mic, cam}   (sent after its microphone started)
offer (SDP) ───────────────────────▶
                            ◀────── answer (SDP)
ice (batched) ◀────────────────────▶ ice
state {mic, cam} ◀─────────────────▶ state             (mute and camera indicators)
hangup ◀───────────────────────────▶ hangup
```

- **Rings are ephemeral sends.** The SDK never queues them: a send throws at once when there is no live link, so a ring cannot arrive minutes later from a retry queue. While the callee is out of reach the caller shows "Not in reach yet · still trying" and keeps ringing every 3 s for 45 s, then ends with **No answer** and sends `meet.cancel`. The callee stops ringing on a cancel, at its deadline, or when no repeat arrived for 10 s (the caller vanished).
- **Ring lifetime.** A ring carries the caller's start time `at` and a `ttl` (45 s, at most 60 s). The callee rings only until `received + ttl`. It ignores a ring that arrived more than `ttl` + 2 minutes (allowed clock skew) after `at`, logging it as a missed call. A sender clock running fast cannot extend a ring past its lifetime after arrival.
- **Call IDs.** Every packet names its call. Only packets for the current call from the device in it are acted on, so late offers, ICE candidates or state for a finished call change nothing. The call log is also the set of seen IDs: a repeated or held ring for any logged call never rings again, across restarts.
- **Everything else** goes as ordinary SDK messages (encrypted, acknowledged, retried). The call-ID check makes a late copy harmless.
- **Busy.** A ring during another call is answered with `decline {busy}`. The caller shows **Busy on another call** and the callee logs it.
- **Crossed calls.** When two people call each other at the same moment, both keep the call with the smaller ID. The losing side cancels its own call and answers the other with the media it already started, with no extra round trip. Only the winning call is logged.
- **Meet closed.** `meet.ring` and `meet.cancel` are opted into the workspace inbox (60 messages, 64 KiB). The policy is `inboxPolicies.meet` in `@suite/contracts`, which the host saves when the workspace opens, so a device holds rings even before Meet was ever opened there. `MEET_INBOX` in `shared/protocol.ts` is the same object, passed to `workspace.onMessage`. Rings that reach a device while Meet is closed are held. If Meet opens while the caller is still ringing, the held ring rings and can be answered. Otherwise it becomes one missed call in the log. Repeated rings for one call are deduplicated by ID.
- **Ringing while Meet is closed.** The shells (web and Mac in `clients/web/main.tsx`, iPhone in `clients/ios/App.tsx`) run `RingWatcher` from `clients/shared/rings.ts`. It reads rings through `workspace.onEvent`, which sees every message without consuming it, so the inbox still holds each ring for Meet. It shows a banner with the caller's name (Contacts, "My device" or a short address), **Ignore** and **Open Meet**, and plays the ring tone on web and Mac. **Open Meet** opens Meet, which rings with the held ring. The banner clears on `meet.cancel` from the caller, at the ring's deadline (`ringDeadline`) or after 10 s without a repeat. Rings that were already stale on arrival never show. The watcher pauses while Meet is on screen, since Meet rings itself. After Meet closes, a call that still rings shows again with its next repeat, and one answered or declined in Meet stays hidden. **Ignore** hides that call. Meet logs it as missed when it next opens. The shell never answers, declines or logs a call. One call shows at a time. A second caller waits in the inbox for Meet.
- **iPhone notification.** On iPhone the watcher also runs while Meet is open and the app is in the background. Each shown ring is posted with `@suite/notifications` (Notifee) as `meet.ring.<call>`, "Call from <name>" or "Video call from <name>", quiet in the foreground where the banner shows. It is withdrawn from Notification Center when the ring ends (`notifications.dismiss`). The shell never asks for notification permission at a ring. Meet's iPhone screen asks once when it opens. iOS suspends JavaScript shortly after the app leaves the foreground, so only rings that arrive in that window are posted, and a notification posted just before suspension stays until the app resumes and withdraws it. On web the same notice uses the browser Notification API only when permission was already granted and the tab is hidden. The Mac's WKWebView has no Notification API, so the Mac shows only the banner.

### Media

- `createRtcSession` uses `{ iceServers: [], bundlePolicy: 'max-bundle' }`. The caller adds an audio and a video transceiver, both `sendrecv`, even when its camera is off. The callee fills both slots. Camera on and off and camera switching are `replaceTrack` calls, so they never need a new offer.
- **Mute** disables the microphone track. **Camera off** stops the camera track, which releases the camera and turns its light off. **Camera on** starts a new capture. **Switch camera** cycles through `enumerateDevices` video inputs (Mac), or toggles `facingMode` between front and back when the device lists only one (iPhone). The switch button appears only when more than one camera is found.
- Remote tracks are gathered into one stream. On the web, the remote `<video>` stays mounted (hidden when the other camera is off) because it also plays their audio.
- **Starting.** The caller starts its microphone (and camera) while ringing, so a permission prompt appears at once. The callee starts it when accepting. A denied or missing microphone ends the call with a message on both sides (`decline {failed}`). A denied camera continues the call with audio and says why.
- **Connection state.** `connected` starts the call timer. `disconnected` shows **Reconnecting…** for up to 15 s, after which the call ends with **Connection lost**. `failed`, or 30 s without connecting, ends the call with **Could not connect**. Each ending sends `meet.hangup`.
- **Ending** (hang-up, the other side's hang-up, failure or leaving Meet) stops every local track and closes the peer connection on both devices. Leaving Meet during a call hangs up. Leaving while a call rings in does not decline it: the held ring rings again if Meet reopens in time.

### Call log

The log is in the device-local data space `meet.local`. That space is neither a peer address nor a group ID, so the SDK keeps it on this device, it survives restarts, and it is never copied to linked devices.

| Document | Collection | Contents |
| --- | --- | --- |
| `meet.log.<nnnnnn>` | `calls` (map) | `<callId>` → `{v, id, peer, dir, video, at, connected?, ended, outcome}` JSON, written once. 200 calls per document |

Outcomes are `completed`, `missed`, `declined`, `busy`, `no-answer`, `cancelled` and `failed`. A call is recorded before its last packet is sent, so a reload right after hanging up keeps it. The last three documents (600 calls) are loaded at startup.

### People

- **My devices** lists linked devices from the workspace roster, with an in-reach dot.
- **Contacts.** `ContactPicker` from `apps/contacts/web/ContactPicker.tsx` / `ios/ContactPicker.tsx` (`requireAddress`, `publish={false}`). Calls go to the device address the person chose on the card.
- **Names.** Callers and log entries are named with `contactsForAddress` from `apps/contacts/shared/export.ts` (read-only), then "My device" for a linked device, else a short address. Names refresh 300 ms after any `contacts.card.*` change and when the device roster changes. Meet never writes Contacts' documents.

## Dependencies

**New native dependency:** `react-native-webrtc` 155.0.2 in `clients/ios` (pod `JitsiWebRTC` 155.0.1). Web uses `react` and `lucide-react`. iPhone uses `react-native`, `react-native-webrtc` and `lucide-react-native`, plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. Meet reads Contacts through `apps/contacts/shared/export.ts` and embeds its two pickers. Ring tones are generated with Web Audio, so no sound file is bundled.

**Permissions and client changes:**
- **Web:** the browser's own camera and microphone prompt.
- **Mac** (`clients/macos`): `NSCameraUsageDescription` and `NSMicrophoneUsageDescription` in `Info.plist`. `Host.swift` grants capture to the bundled `suite://app` main frame only and denies everything else. macOS still asks once per app. Media plays without a click (`mediaTypesRequiringUserActionForPlayback = []`). The ad hoc signature has no hardened runtime, so no entitlements are needed.
- **iPhone** (`clients/ios`): `NSMicrophoneUsageDescription`, a reworded `NSCameraUsageDescription` and the `audio` background mode in `Info.plist`, so a call continues when the screen locks. `AppDelegate.swift` sets WebRTC's audio session to video chat mode with speaker as default and Bluetooth allowed, since WebRTC's default plays through the earpiece.

## Test results

Run on 2026-12-18 against suite commit `2775bdc` and SDK checkout `11afca84`.

**Pure logic and in-memory fixture** (`tests/meet.test.ts`, `createTestWorkspace`: no networking, encryption or SDK persistence): **7/7 pass.**
- Every packet type round-trips. 24 malformed, foreign, oversized or out-of-range packets are rejected.
- Ring expiry by arrival time, by sender time with 2 minutes of skew, and with a fast sender clock.
- Call IDs are unique, valid and time-ordered. Both sides of a crossed call pick the same winner.
- Call records round-trip and bad ones are rejected. The log writes each call once, rolls over after 200 and reloads newest first.
- Media errors map to readable messages.

**Real SDK in Node** (`tests/sync.test.ts`, `createReplicas`: the engine's WebAssembly build behind real `Workspace`s over in-memory links, three replicas: Alice's Mac and phone linked, and Bob. Media is `FakeMedia`): **9/9 pass.**
- **First demo signaling:** Mac video-calls its linked phone. The phone rings (named "My device"), accepts with video and both connect. Mute and camera off and on show on the other side, and turning the camera off releases it. The phone hangs up: both log `completed` with a connected time and every fake track is released.
- **Two people:** Bob declines and the Mac sees **Declined**. Bob calls back and they connect. An audio call never opens the camera. Closing Meet ends the call on the other side.
- **Out of reach:** with Bob's link cut, the ring fails at once and nothing rings. When Bob returns, the repeated ring rings him. Unanswered, the caller ends with `no-answer` and Bob logs `missed`. A ring whose caller vanished stops after the silence window.
- **Stale signaling:** a five-minute-old ring is logged as missed and does not ring. The same ID with a fresh clock still never rings. Ring, accept, offer and state for a finished call change nothing and start no media. A cancel for a never-seen ring logs one missed call. Another device cannot cancel someone else's call. Leaving Meet while ringing out cancels the call.
- **Busy:** a second caller gets `busy` while the call in progress continues.
- **Crossed calls:** both call at once and end up in one connected call with the smaller ID. Only it is logged.
- **Meet closed (workspace inbox):** rings are held while Bob's Meet is closed. Opening Meet in time rings and the call connects. When Meet stays closed for the whole call, opening it later records exactly one missed call and nothing rings.
- **Failures:** a denied microphone ends the call as `failed` on both sides with a message. A denied camera continues with audio and a note. A dropped connection shows reconnecting, recovers, then ends with "Connection lost" after the reconnect window, on both sides.
- **Durable restart:** the call log survives a restart, and a ring with that call's ID afterwards does not ring.

**Browser, web client** (`tests/browser.mjs`, Chromium from Playwright 1.65.2 against the shared `npm run dev` server, `--use-fake-device-for-media-stream`): **passes**, two consecutive runs on the final code. Two linked profiles, real SDK signaling over the browser transport, a real `RTCPeerConnection`:
- The Mac profile video-calls "My device", the phone profile rings and accepts with video.
- Both show a running call timer. Each remote `<video>` has a moving picture (320×180 fake camera) and a live audio track. Inbound audio bytes keep growing on both. The selected ICE pair succeeded with `iceServers` empty.
- Mute on the phone shows **muted** on the Mac. Camera off on the Mac stops its camera track and the phone shows the avatar. Camera on brings the picture back.
- Hang-up from the phone ends the call on both. Every captured track is `ended` and every peer connection is `closed`. The Mac log shows **Outgoing video · 0:03**.
- A second call is declined and the caller sees **Declined**. After reloading the phone, its log shows **You declined** and **Incoming video**.
- No request left the dev server's origin. No page errors.

**Shell ringing while Meet is closed** (added later on 2026-12-18, suite commit `0fe4a8b` plus uncommitted work):
- `tests/sync.test.ts` (real SDK replicas), now **10/10**: "Meet never opened: the shell shows the ring without taking it, and Meet opened from the banner answers". Bob has never opened Meet. His opt-in comes from `inboxPolicies`. The shell's `RingWatcher` shows Alice's video call, and the inbox still holds the ring. Opening Meet rings with the held ring, and the call connects. After Meet closes the finished call does not show again. A second call that Alice cancels clears the banner and becomes one missed call when Meet opens.
- `tests/shell.test.ts` (pure logic, fake event host and fake notifier), 8/8: caller name, repeats, cancel only from the caller, stale, foreign, malformed and own packets ignored, one call at a time, silence and deadline expiry, pausing for Meet, Ignore, the slow-name fallback, the contract policy, one notification per ring that is quiet in the foreground and withdrawn when the ring ends, and none without permission or when the ring ends while scheduling.
- `tests/handoffs.mjs` (Chromium against the shared dev server, two linked profiles, real SDK over the browser transport and real WebRTC): **passes**. With the phone profile on the launcher, never having opened Meet, the banner shows "My device · Incoming video call". **Open Meet** shows **Accept with video**, and the call connects. With the phone in Keep, a call the Mac hangs up shows and then clears the banner. `tests/browser.mjs` still passes.

**Typecheck:** `npm run typecheck` passes for the whole project.

**Mac smoke** (`npm run mac:smoke`): passes, including the new media checks (secure context, `getUserMedia` present, WebRTC loopback over host candidates under the page's CSP). No camera or microphone was opened.

**iPhone:** Release build for a device succeeds and is installed. Not launched.

**Not run:** a call in the native Mac app, Meet on the iPhone, Bonjour/TCP between Mac and iPhone, WebRTC between two physical devices on an isolated Wi-Fi network, the internet-disconnected setup, a real camera and microphone, and camera switching with real cameras. There are no device results.

## Integration needs

- [x] **Mac host camera and microphone:** done (see Permissions). WKWebView treats `suite://` pages as a secure context, which was checked in a test window and is covered by `npm run mac:smoke`.
- [x] **iPhone WebRTC:** done. `react-native-webrtc` is linked, pods are installed, `ios/rtc.ts` is wired up, and the Release device build succeeds with React Native 0.82.1 and the New Architecture.
- [x] **Hold rings from first launch: done.** `inboxPolicies.meet` in `@suite/contracts` is `{ keep: ['meet.ring', 'meet.cancel'], maxCount: 60, maxBytes: 64 * 1024 }`, and `MEET_INBOX` now is that value. Verified on real SDK replicas: a device that never opened Meet has the opt-in at startup and holds the ring (`tests/sync.test.ts`, "Meet never opened").
- [x] **Ring while Meet is closed: done** on web, Mac and iPhone (see [Signaling](#signaling)). Verified by pure logic and a fake notifier in `tests/shell.test.ts`, on real SDK replicas (the shell sees the ring, the inbox keeps it, Meet opened from the banner rings and connects, and a cancel clears the banner and becomes one missed call), and in Chromium with `tests/handoffs.mjs`. **Not run:** the Mac app (needs `npm run mac:ui`) and the iPhone banner and Notifee notification (need a rebuild). Both are type-checked only.
- [ ] **First demo on hardware:** call between the Mac app and the iPhone on Wi-Fi with the router's uplink unplugged and cellular off, in both directions. Allow the camera and microphone on both. Test mute, camera off and on, camera switching on the iPhone, speaker audio, and hang-up from each side. Then check that the camera light goes off and macOS's microphone indicator clears. Record the results here.

## Remaining gaps

- One-to-one only. Group calls are a later milestone in the brief.
- One call at a time per device. A call goes to the one device address chosen, not to all of a person's devices.
- No STUN or TURN, by design. Devices on different subnets, or behind client isolation on a guest Wi-Fi network, cannot connect, and the call ends with **Could not connect** after 30 s.
- No ICE restart. A dropped media path gets 15 s to recover by itself.
- No screen sharing, recording, in-call chat or picture-in-picture outside the app.
- The iPhone suspends JavaScript in the background, so signaling stops when the app is not in the foreground. The shell's notification covers only the few seconds before suspension. Answering calls on a locked iPhone would need CallKit and PushKit, which require Apple's servers and do not fit the offline design.
- Tapping the iPhone notification opens the app on its current screen, not Meet. The banner then offers **Open Meet** if the call still rings.
- Ring tones play only where the browser allows audio. A page that has had no click may ring silently. The call screen still shows the call.
