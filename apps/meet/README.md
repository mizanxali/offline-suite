# Offline Meet

One-to-one audio and video calls between devices on the same network, with no internet. The two devices ring, answer and exchange their WebRTC offer, answer and ICE candidates as SDK messages. The microphone and camera travel over a separate WebRTC peer connection set up with **no STUN or TURN servers**, so the devices reach each other through their local addresses. Calls support mute, camera on and off, camera switching and hang-up. Every call has an ID and a ring lifetime, so stale signaling can never ring later. Each device keeps its own call log.

For example, two devices on a Wi-Fi network with no internet make a two-way video call, end it cleanly, and release the camera and microphone on both sides.

## Features

- Audio and video calls to your own linked devices, or to other people from Contacts or by device address.
- Mute, camera on and off, camera switching and hang-up, with the other side's mute and camera state shown.
- Ringing with a lifetime: a ring that arrives late never rings, and a call to someone out of reach keeps trying for 45 s.
- Busy and crossed-call handling: two people calling each other at once end up in one call.
- An incoming-call banner from any app while Meet is closed, and a notification on the iPhone.
- A local call log on each device, with outcomes such as completed, missed, declined and no answer.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=meet-a and ?profile=meet-b
```

Link the two profiles (Devices → Create link code / Join), open Meet in both, and use the phone or video icon next to the other device under **My devices**. To call another person, choose **Choose from Contacts** or paste their address from **Your call address** into **Call an address**. The browser asks for camera and microphone access on the first call. `localhost` counts as a secure page. A plain-HTTP LAN address does not, and there Meet says the window has no camera or microphone access.

## Code layout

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
- **Meet closed.** `meet.ring` and `meet.cancel` are opted into the workspace inbox (60 messages, 64 KiB) through `inboxPolicies.meet` in `@suite/contracts`, which the host saves when the workspace starts, so a device holds rings even before Meet was ever opened there. If Meet opens while the caller is still ringing, the held ring rings and can be answered. Otherwise it becomes one missed call in the log. Repeated rings for one call are deduplicated by ID.
- **Ringing while Meet is closed.** The web, Mac and iPhone shells run `RingWatcher` from `clients/shared/rings.ts`. It reads rings through `workspace.onEvent`, which sees every message without consuming it, so the inbox still holds each ring for Meet. It shows a banner with the caller's name (from Contacts, "My device" or a short address), **Ignore** and **Open Meet**, and plays the ring tone on the web and Mac. **Open Meet** opens Meet, which rings with the held ring. The banner clears on `meet.cancel` from the caller, at the ring's deadline or after 10 s without a repeat. Rings that were already stale on arrival never show. The watcher pauses while Meet is on screen, since Meet rings itself. **Ignore** hides that call, and Meet logs it as missed when it next opens. The shell never answers, declines or logs a call. One call shows at a time, and a second caller waits in the inbox for Meet.
- **iPhone notification.** On the iPhone the watcher also runs while the app is in the background. Each shown ring is posted with `@suite/notifications` as "Call from <name>" or "Video call from <name>", quiet in the foreground where the banner shows, and withdrawn from Notification Center when the ring ends. Meet's iPhone screen asks for notification permission once when it opens. iOS suspends JavaScript shortly after the app leaves the foreground, so only rings that arrive in that window are posted. On the web the same notice uses the browser Notification API only when permission was already granted and the tab is hidden. The Mac's WKWebView has no Notification API, so the Mac shows only the banner.

### Media

- `createRtcSession` uses `{ iceServers: [], bundlePolicy: 'max-bundle' }`. The caller adds an audio and a video transceiver, both `sendrecv`, even when its camera is off. The callee fills both slots. Camera on and off and camera switching are `replaceTrack` calls, so they never need a new offer.
- **Mute** disables the microphone track. **Camera off** stops the camera track, which releases the camera and turns its light off. **Camera on** starts a new capture. **Switch camera** cycles through `enumerateDevices` video inputs (Mac), or toggles `facingMode` between front and back when the device lists only one (iPhone). The switch button appears only when more than one camera is found.
- Remote tracks are gathered into one stream. On the web, the remote `<video>` stays mounted (hidden when the other camera is off) because it also plays their audio.
- **Starting.** The caller starts its microphone (and camera) while ringing, so a permission prompt appears at once. The callee starts it when accepting. A denied or missing microphone ends the call with a message on both sides. A denied camera continues the call with audio and says why.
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
- **Contacts.** `ContactPicker` from Contacts (`requireAddress`, `publish={false}`). Calls go to the device address the person chose on the card.
- **Names.** Callers and log entries are named with `contactsForAddress` from `apps/contacts/shared/export.ts` (read-only), then "My device" for a linked device, else a short address. Names refresh 300 ms after any `contacts.card.*` change and when the device roster changes. Meet never writes Contacts' documents.

## Dependencies and permissions

The iPhone client links `react-native-webrtc` 155.0.2 (pod `JitsiWebRTC` 155.0.1). Web uses `react` and `lucide-react`. iPhone uses `react-native`, `react-native-webrtc` and `lucide-react-native`. Both use `@suite/workspace`, `@suite/ui` and `@suite/contracts`, read Contacts through `apps/contacts/shared/export.ts` and embed its pickers. Ring tones are generated with Web Audio, so no sound file is bundled.

- **Web:** the browser's own camera and microphone prompt.
- **Mac:** `NSCameraUsageDescription` and `NSMicrophoneUsageDescription` in the app's `Info.plist`. The Swift host grants capture to the bundled app page only and denies everything else. macOS still asks once per app. Media plays without a click.
- **iPhone:** `NSMicrophoneUsageDescription`, `NSCameraUsageDescription` and the `audio` background mode, so a call continues when the screen locks. The app sets WebRTC's audio session to video chat mode with the speaker as default and Bluetooth allowed, since WebRTC's default plays through the earpiece.

## Known limitations

- One-to-one only. Group calls are not built.
- One call at a time per device. A call goes to the one device address chosen, not to all of a person's devices.
- No STUN or TURN, by design. Devices on different subnets, or behind client isolation on a guest Wi-Fi network, cannot connect, and the call ends with **Could not connect** after 30 s.
- No ICE restart. A dropped media path gets 15 s to recover by itself.
- No screen sharing, recording, in-call chat or picture-in-picture outside the app.
- The iPhone suspends JavaScript in the background, so signaling stops when the app is not in the foreground. Answering calls on a locked iPhone would need CallKit and PushKit, which require Apple's servers and do not fit the offline design.
- Tapping the iPhone notification opens the app on its current screen, not Meet. The banner then offers **Open Meet** if the call still rings.
- Ring tones play only where the browser allows audio. A page that has had no click may ring silently. The call screen still shows the call.

## Tests

```sh
npx tsx --test apps/meet/tests/*.test.ts
node apps/meet/tests/browser.mjs            # needs npm run dev; SHOT=/tmp/meet saves screenshots
npm run typecheck
```

**Pure logic and in-memory fixture** (`tests/meet.test.ts`): every packet type round-trips and 24 malformed, foreign, oversized or out-of-range packets are rejected. Ring expiry by arrival time, by sender time with 2 minutes of skew, and with a fast sender clock. Unique, time-ordered call IDs and the crossed-call winner. The call log writing each call once, rolling over after 200 and reloading newest first. Media error messages.

**Real SDK in Node** (`tests/sync.test.ts`, three replicas: Alice's Mac and phone linked, and Bob, with fake media):

- The Mac video-calls its linked phone, which rings as "My device", accepts with video and connects. Mute and camera state show on the other side, turning the camera off releases it, and hanging up logs `completed` on both and releases every track.
- Bob declines, then calls back and connects. An audio call never opens the camera. Closing Meet ends the call on the other side.
- With Bob's link cut, the ring fails at once and nothing rings. When Bob returns, the repeated ring rings him. Unanswered, the caller ends with `no-answer` and Bob logs `missed`.
- A five-minute-old ring is logged as missed and does not ring. Packets for a finished call change nothing, and another device cannot cancel someone else's call.
- A second caller gets `busy`. Two people calling each other at once end up in one connected call.
- Rings are held while Bob's Meet is closed, and opening Meet in time rings and connects. On a device that has never opened Meet, the shell shows the ring without taking it, and Meet opened from the banner answers it.
- A denied microphone ends the call on both sides. A denied camera continues with audio. A dropped connection recovers, or ends with "Connection lost" after the reconnect window.
- The call log survives a restart, and a ring with a logged call's ID afterwards does not ring.

**Shell** (`tests/shell.test.ts` at the root, fake event host and notifier): caller names, repeats, cancel only from the caller, stale and foreign packets ignored, one call at a time, expiry, pausing for Meet, Ignore, and one notification per ring that is withdrawn when the ring ends.

**Browser** (`tests/browser.mjs` and `tests/handoffs.mjs`, two linked Chromium profiles with fake camera and microphone, real SDK signaling and a real `RTCPeerConnection` with no ICE servers): a video call connects with moving pictures and live audio both ways. Mute and camera off show on the other side, hang-up ends every track and connection on both, and the log shows the call. A declined call shows **Declined**. With the other profile on the launcher, the shell's banner shows the call and **Open Meet** connects it. No request left the dev server's origin.

**Builds:** the Mac app's smoke test checks a secure context, `getUserMedia` and a WebRTC loopback over local candidates under the page's content security policy, without opening a camera or microphone. An iPhone Release build with WebRTC is installed on an iPhone 16.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Calls:** audio calls connected in both directions. Mute on the phone showed *muted* on the Mac, hang-up from either side ended both, and both call logs recorded the calls. Video, camera switching and speaker routing are still to be checked.
- **Found and fixed:** the first call from the phone asked for the microphone mid-ring and failed. The phone now asks for the microphone (and the camera for video) before ringing or answering.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the call controls and recent calls.

The app suite passed 17 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Call between the Mac app and the iPhone on Wi-Fi with the router's uplink unplugged and cellular off, in both directions. Allow the camera and microphone on both. Test mute, camera off and on, camera switching on the iPhone, speaker audio, and hang-up from each side. Then check that the camera light goes off and macOS's microphone indicator clears.
- [ ] Check the ring banner in the Mac app, and the banner and notification on the iPhone.
