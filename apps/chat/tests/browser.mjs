// Real SDK in Chromium: two browser profiles on one origin acting as two
// different people (not linked: each has its own identity), chatting through
// the Chat web view over the SDK's BroadcastChannel tab transport. Needs the
// dev server already running:
//   npm run dev            (in another terminal)
//   node apps/chat/tests/browser.mjs [http://localhost:5173/]
// SHOTS=/tmp/chat saves screenshots. Profiles get a fresh suffix per run.
// Not covered: Bonjour, WebRTC Direct, the Mac app, iPhone, or a network break
// (tabs on one origin cannot be separated); the Node replica tests cover
// offline, reconnect and restart.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const shots = process.env.SHOTS;
const run = Date.now().toString(36);
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.setDefaultTimeout(20000);
  });
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const openChat = async (page, profile) => {
    await page.goto(`${origin}?profile=${profile}`);
    await page.locator('.tile').first().waitFor();
    await page.getByLabel('Find apps').fill('chat');
    await button(page, 'Chat').click();
    await page.locator('.ch-me code').waitFor();
  };
  await openChat(a, `chat-a-${run}`);
  await openChat(b, `chat-b-${run}`);
  const addrA = await a.locator('.ch-me code').getAttribute('title');
  const addrB = await b.locator('.ch-me code').getAttribute('title');
  assert.notEqual(addrA, addrB);
  console.log('two separate people opened Chat');

  // A starts a chat with B by address, as until Contacts hands one over.
  await a.bringToFront();
  await button(a, 'New chat').click();
  await a.getByPlaceholder('Name').fill('Bob');
  await a.getByPlaceholder('off1…').fill(addrB);
  await button(a, 'Start chat').click();
  await a.getByLabel('Message').fill('Hello from A 👋');
  await a.getByLabel('Message').press('Enter');
  await a.locator('.ch-row.mine').first().waitFor();

  // B receives it once, in a new conversation from an unknown sender.
  await b.bringToFront();
  const conv = b.locator('.ch-convs button', { hasText: 'Hello from A' });
  await conv.waitFor();
  assert.match(await conv.innerText(), /Unknown sender/);
  await conv.click();
  await b.locator('.ch-row').filter({ hasText: 'Hello from A 👋' }).waitFor();
  console.log('B received the message');

  // A sees delivery, then read, since B has the conversation open.
  await a.locator('.ch-row.mine [aria-label="Read"]').waitFor();
  console.log('A sees Read');

  // Typing travels live and clears when the draft empties.
  await b.getByLabel('Message').pressSequentially('typing a reply', { delay: 20 });
  await a.locator('.ch-typing-line', { hasText: 'Typing…' }).waitFor();
  if (shots) await a.screenshot({ path: `${shots}-a-typing.png` });
  await b.getByLabel('Message').fill('');
  await a.locator('.ch-typing-line').waitFor({ state: 'detached' });
  console.log('typing indicator shown, then cleared');

  // B replies to A's message.
  await b.locator('.ch-row').filter({ hasText: 'Hello from A' }).hover();
  await b.getByRole('button', { name: 'Reply' }).first().click();
  await b.getByLabel('Message').fill('Hi A, got it');
  await b.getByLabel('Message').press('Enter');
  await a.locator('.ch-row').filter({ hasText: 'Hi A, got it' }).waitFor();
  assert.match(await a.locator('.ch-row').filter({ hasText: 'Hi A, got it' }).innerText(), /Hello from A/);
  await b.locator('.ch-row.mine [aria-label="Read"]').waitFor();
  console.log('reply with quote arrived, B sees Read');

  await a.waitForTimeout(1500);
  assert.equal(await a.locator('.ch-row').count(), 2, 'no duplicates on A');
  assert.equal(await b.locator('.ch-row').count(), 2, 'no duplicates on B');
  if (shots) {
    await a.screenshot({ path: `${shots}-a.png` });
    await b.screenshot({ path: `${shots}-b.png` });
  }

  // B reloads: the transcript comes back from the local store.
  await b.reload();
  await b.locator('.tile').first().waitFor();
  await b.getByLabel('Find apps').fill('chat');
  await button(b, 'Chat').click();
  await b.locator('.ch-convs button', { hasText: 'got it' }).click();
  await b.locator('.ch-row').nth(1).waitFor();
  assert.equal(await b.locator('.ch-row').count(), 2);
  console.log('B reloaded with its transcript intact');

  assert.deepEqual(errors, [], 'no page errors');
  console.log('PASS');
} finally {
  await browser.close();
}
