// Real SDK and real WebRTC in Chromium: two linked browser profiles on a running
// dev server, with Chromium's fake camera and microphone. "mac" and "phone" are
// both browser profiles here; this is not a device test.
//   node apps/meet/tests/browser.mjs [http://localhost:5173/]
// Set SHOT=/path/prefix to save screenshots.
//
// Checks the first demo on the web client: a video call rings, is answered,
// carries live video and audio both ways over a WebRTC connection with no
// STUN or TURN server, shows mute and camera-off on the other side, hangs up
// cleanly on both and stops every camera and microphone track. No request
// leaves the dev server's origin.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const run = Date.now().toString(36);
const shot = async (page, name) => {
  if (!process.env.SHOT) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOT}-${name}.png` });
};
const browser = await chromium.launch({
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
  ],
});
const errors = [];
const foreign = [];
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write', 'camera', 'microphone'],
    viewport: { width: 1300, height: 900 },
  });
  // Record every captured track so the test can check they were all stopped.
  await ctx.addInitScript(() => {
    const md = navigator.mediaDevices;
    if (!md?.getUserMedia) return;
    const get = md.getUserMedia.bind(md);
    window.__tracks = [];
    md.getUserMedia = async (c) => {
      const s = await get(c);
      window.__tracks.push(...s.getTracks());
      return s;
    };
    const PC = window.RTCPeerConnection;
    window.__pcs = [];
    window.RTCPeerConnection = class extends PC {
      constructor(config) {
        super(config);
        window.__pcs.push({ pc: this, config });
      }
    };
  });
  const host = new URL(origin).host;
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (!['data:', 'blob:'].includes(u.protocol) && u.host !== host) foreign.push(r.url());
    });
    page.setDefaultTimeout(20000);
  });
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const open = async (page, name) => {
    if (
      await button(page, 'All apps')
        .isVisible()
        .catch(() => false)
    )
      await button(page, 'All apps').click();
    await page.getByLabel('Find apps').fill(name.toLowerCase());
    await page.locator('.tile', { hasText: name }).click();
  };

  const mac = await ctx.newPage();
  await mac.goto(origin + `?profile=meet-mac-${run}`);
  await mac.locator('.tile').first().waitFor();
  await button(mac, 'Create workspace').click();
  await mac.getByLabel('Shared pad').waitFor();
  const phone = await ctx.newPage();
  await phone.goto(origin + `?profile=meet-phone-${run}`);
  await phone.locator('.tile').first().waitFor();
  await mac.bringToFront();
  await mac.locator('.connection').click();
  await phone.locator('.connection').click();
  await button(mac, 'Create link code').click();
  await button(mac, 'Copy link code').click();
  await button(mac, 'Copied').waitFor();
  const code = await mac.evaluate(() => navigator.clipboard.readText());
  await phone.bringToFront();
  await phone.locator('summary').click();
  await phone.getByLabel('Link code', { exact: true }).fill(code);
  await button(phone, 'Join').click();
  await phone.locator('.device').nth(1).waitFor();
  await button(mac, 'Close devices').click();
  await button(phone, 'Close devices').click();
  console.log('Linked two profiles');

  await open(mac, 'Meet');
  await open(phone, 'Meet');
  await mac.getByRole('heading', { name: 'Start a call' }).waitFor();
  await phone.getByRole('heading', { name: 'Start a call' }).waitFor();
  await shot(mac, 'home');

  // The Mac video-calls the phone.
  await mac.bringToFront();
  await button(mac, 'Video call My device').click();
  await mac.getByText(/Ringing…|Not in reach/).waitFor();
  await phone.bringToFront();
  await button(phone, 'Accept with video').waitFor();
  await shot(phone, 'ringing');
  console.log('The phone rings');
  await button(phone, 'Accept with video').click();

  const connected = (page) =>
    page
      .locator('.mt-status', { hasText: /^\d+:\d\d/ })
      .or(page.locator('.mt-status', { hasText: /· \d+:\d\d/ }));
  await connected(mac).first().waitFor({ timeout: 30000 });
  await connected(phone).first().waitFor({ timeout: 30000 });
  console.log('Connected on both');

  // Live video both ways: the remote element has a picture and keeps playing.
  const playing = (page) =>
    page.evaluate(async () => {
      const v = document.querySelector('video.mt-remote');
      if (!v || !v.videoWidth) return { ok: false };
      const t = v.currentTime;
      await new Promise((r) => setTimeout(r, 700));
      const s = v.srcObject;
      return {
        ok: v.currentTime > t,
        width: v.videoWidth,
        height: v.videoHeight,
        audio: s.getAudioTracks().map((t) => t.readyState),
        video: s.getVideoTracks().map((t) => t.readyState),
      };
    });
  for (const [name, page] of [
    ['mac', mac],
    ['phone', phone],
  ]) {
    await page.waitForFunction(
      () => document.querySelector('video.mt-remote')?.videoWidth > 0,
      null,
      { timeout: 20000 },
    );
    const r = await playing(page);
    console.log(`${name} receives`, r);
    assert.ok(r.ok, `${name}: remote video plays`);
    assert.deepEqual(r.audio, ['live'], `${name}: remote audio track`);
  }
  // Audio really flows: inbound audio bytes grow, and every connection used no ICE servers.
  for (const [name, page] of [
    ['mac', mac],
    ['phone', phone],
  ]) {
    const a = await page.evaluate(async () => {
      const { pc, config } = window.__pcs.at(-1);
      const bytes = async () => {
        let n = 0;
        (await pc.getStats()).forEach((s) => {
          if (s.type === 'inbound-rtp' && s.kind === 'audio') n += s.bytesReceived;
        });
        return n;
      };
      const first = await bytes();
      await new Promise((r) => setTimeout(r, 800));
      let pair = null;
      (await pc.getStats()).forEach((s) => {
        if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
      });
      return {
        grew: (await bytes()) > first,
        servers: config.iceServers?.length ?? 0,
        pair: !!pair,
      };
    });
    console.log(`${name} audio`, a);
    assert.ok(a.grew, `${name}: audio bytes arrive`);
    assert.equal(a.servers, 0, 'no STUN or TURN server');
    assert.ok(a.pair, `${name}: a direct candidate pair`);
  }
  await shot(mac, 'in-call');

  // Mute on the phone shows on the Mac; camera off on the Mac shows on the phone.
  await phone.bringToFront();
  await button(phone, 'Mute').click();
  await mac.locator('.mt-tag', { hasText: 'muted' }).waitFor();
  console.log('Mute shows on the other side');
  await mac.bringToFront();
  await button(mac, 'Turn camera off').click();
  await phone.locator('.mt-who').waitFor();
  const camStopped = await mac.evaluate(() =>
    window.__tracks.filter((t) => t.kind === 'video').every((t) => t.readyState === 'ended'),
  );
  assert.ok(camStopped, 'turning the camera off stops it');
  await button(mac, 'Turn camera on').click();
  await phone.locator('.mt-who').waitFor({ state: 'detached' });
  await phone.waitForFunction(() => document.querySelector('video.mt-remote')?.videoWidth > 0);
  console.log('Camera off and on show on the other side');

  // Hang up from the phone: both end and every track stops.
  await phone.bringToFront();
  await button(phone, 'Hang up').click();
  await mac.locator('.mt-status', { hasText: 'Call ended' }).waitFor();
  await phone.locator('.mt-status', { hasText: 'Call ended' }).waitFor();
  for (const [name, page] of [
    ['mac', mac],
    ['phone', phone],
  ]) {
    const r = await page.evaluate(() => ({
      tracks: window.__tracks.map((t) => t.readyState),
      pcs: window.__pcs.map(({ pc }) => pc.signalingState),
    }));
    console.log(`${name} after hang-up`, r);
    assert.ok(
      r.tracks.length && r.tracks.every((s) => s === 'ended'),
      `${name}: camera and microphone released`,
    );
    assert.ok(
      r.pcs.every((s) => s === 'closed'),
      `${name}: peer connection closed`,
    );
  }
  await shot(mac, 'ended');
  await button(mac, 'Close').click();
  await mac.locator('.mt-log li').first().waitFor();
  const entry = await mac.locator('.mt-log li').first().textContent();
  console.log('Mac log:', entry);
  assert.match(entry, /Outgoing video · 0:\d\d/);

  // Decline, then the log on the phone after a reload.
  await button(phone, 'Close').click();
  await mac.bringToFront();
  await button(mac, 'Audio call My device').first().click();
  await phone.bringToFront();
  await button(phone, 'Decline').click();
  await mac.locator('.mt-status', { hasText: 'Declined' }).waitFor();
  console.log('Decline reaches the caller');
  await phone.locator('.mt-log li').nth(1).waitFor();
  console.log('Phone log before reload:', await phone.locator('.mt-log li').allTextContents());
  await phone.reload();
  await open(phone, 'Meet');
  await phone.getByRole('heading', { name: 'Recent calls' }).waitFor();
  await phone.waitForTimeout(1500);
  console.log(
    'Phone after reload:',
    (await phone.locator('.meet-app').textContent()).slice(0, 400),
  );
  await phone.locator('.mt-log li').nth(1).waitFor();
  const log = await phone.locator('.mt-log li').allTextContents();
  console.log('Phone log after reload:', log);
  assert.match(log[0], /You declined/);
  assert.match(log[1], /Incoming video/);

  assert.deepEqual(foreign, [], 'no request left the origin');
  const real = errors.filter((e) => !/favicon|ResizeObserver/.test(e));
  assert.deepEqual(real, [], 'no page errors');
  console.log('PASS');
} finally {
  await browser.close();
}
