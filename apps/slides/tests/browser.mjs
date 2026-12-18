// Real SDK in Chromium: two browser profiles on one origin (slides-a plays the
// Mac, slides-b plays the phone), linked over the SDK's BroadcastChannel tab
// transport. B edits a title, then acts as the remote for A's presentation.
// Needs the dev server already running:
//   npm run dev            (in another terminal)
//   node apps/slides/tests/browser.mjs [http://localhost:5173/]
// SHOTS=/tmp/slides saves screenshots. Not covered: Bonjour, WebRTC Direct,
// the Mac app, iPhone, or a network break (tabs on one origin cannot be
// separated); the Node replica tests cover offline and reconnect.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://localhost:5173/';
const shots = process.env.SHOTS;
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 900 },
  });
  const errors = [];
  ctx.on('page', (page) => {
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.setDefaultTimeout(15000);
  });
  const a = await ctx.newPage(),
    b = await ctx.newPage();
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  await a.goto(origin + '?profile=slides-a');
  await b.goto(origin + '?profile=slides-b');
  await a.locator('.tile').first().waitFor();
  await b.locator('.tile').first().waitFor();

  // Link the two profiles as a person would, from Devices.
  await a.locator('.connection').click();
  await b.locator('.connection').click();
  await button(a, 'Create link code').click();
  await a.bringToFront();
  await button(a, 'Copy link code').click();
  await button(a, 'Copied').waitFor();
  const code = await a.evaluate(() => navigator.clipboard.readText());
  await b.bringToFront();
  await b.locator('summary').click();
  await b.getByLabel('Link code', { exact: true }).fill(code);
  await button(b, 'Join').click();
  await b.locator('.device').nth(1).waitFor();
  await a.locator('.device').nth(1).waitFor();
  await button(a, 'Close devices').click();
  await button(b, 'Close devices').click();
  console.log('linked slides-a and slides-b');

  // Is Slides listed in this dev server's shell?
  await a.getByLabel('Find apps').fill('slides');
  await button(a, 'Slides').click();
  const inShell = await a
    .locator('.slides-app')
    .waitFor({ timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  const harness = new URL(`/@fs${process.cwd()}/apps/slides/tests/harness/index.html`, origin).href;
  const openSlides = async (page, profile) => {
    if (inShell) {
      await page.goto(origin + '?profile=' + profile);
      await page.getByLabel('Find apps').fill('slides');
      await button(page, 'Slides').click();
    } else await page.goto(harness + '?profile=' + profile);
    await page.locator('.slides-app').waitFor();
  };
  console.log(inShell ? 'Slides is listed in the shell' : 'shell does not list Slides yet; using tests/harness');
  await openSlides(a, 'slides-a');
  await openSlides(b, 'slides-b');

  // Adds a slide on A and waits until the editor shows it.
  const addSlide = async (n) => {
    await button(a, 'Slide').click();
    await a.waitForFunction(
      (n) => [...document.querySelectorAll('.sl-thumb')].findIndex((t) => t.classList.contains('on')) === n,
      n,
    );
    await a.waitForFunction(() => document.querySelector('[aria-label="Slide title"]')?.value === '');
  };

  // A makes a deck with three slides.
  await button(a, 'New deck').first().click();
  await a.getByLabel('Deck title').fill('Launch review');
  await a.getByLabel('Slide title').fill('Welcome');
  await addSlide(1);
  await a.getByLabel('Slide title').fill('Numbers');
  await a.getByLabel('Text box').first().fill('Up 40% since spring');
  await a.locator('.sl-notes textarea').fill('Pause after the number.');
  await addSlide(2);
  await a.getByLabel('Slide title').fill('Next steps');
  await a.getByLabel('Slide title').blur();
  await a.locator('.sl-thumb').nth(2).waitFor();
  console.log('A created a three-slide deck');

  // B sees the deck and edits the second slide's title.
  await b.locator('.sl-thumb').nth(2).waitFor();
  await b.getByLabel('Deck title').and(b.locator('[value="Launch review"]')).waitFor();
  await b.locator('.sl-thumb').nth(1).click();
  await b.getByLabel('Slide title').and(b.locator('textarea')).waitFor();
  await b.waitForFunction(() => document.querySelector('[aria-label="Slide title"]')?.value === 'Numbers');
  await b.getByLabel('Slide title').fill('Numbers that matter');
  await b.getByLabel('Slide title').blur();
  await a.locator('.sl-thumb').nth(1).getByText('Numbers that matter').waitFor();
  console.log('B edited a title; A shows it');

  // A adds a labelled example image to slide 2; B shows it once the bytes arrive.
  await a.locator('.sl-thumb').nth(1).click();
  await button(a, 'Example image (sample)').click();
  await a.locator('.sl-stage img').waitFor();
  await b.locator('.sl-stage img').waitFor();
  const shaA = await a.locator('.sl-stage img').evaluate(async (img) => {
    const buf = await (await fetch(img.src)).arrayBuffer();
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (x) => x.toString(16).padStart(2, '0')).join('');
  });
  const shaB = await b.locator('.sl-stage img').evaluate(async (img) => {
    const buf = await (await fetch(img.src)).arrayBuffer();
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (x) => x.toString(16).padStart(2, '0')).join('');
  });
  assert.equal(shaB, shaA);
  console.log('the example image reached B and its SHA-256 matches:', shaA.slice(0, 16) + '…');

  // A presents from slide 1; B is the remote.
  await a.locator('.sl-thumb').nth(0).click();
  await button(a, 'Present').click();
  await a.locator('.sl-show').waitFor();
  const audience = await a.locator('.sl-show').innerText();
  assert.ok(!audience.includes('Pause after the number'), 'no notes in the audience view');
  await button(b, 'Remote').click();
  await b.locator('.sl-remote').getByText('Slide 1 of 3').waitFor();
  await b.getByRole('button', { name: /Next/ }).click();
  await a.locator('.sl-show .bar').getByText('2 / 3').waitFor({ state: 'attached' });
  await b.locator('.sl-remote').getByText('Slide 2 of 3').waitFor();
  await b.locator('.sl-remote .notes').getByText('Pause after the number.').waitFor();
  const shown = await a.locator('.sl-show .frame').innerText();
  assert.match(shown, /Numbers that matter/);
  assert.ok(!shown.includes('Pause after the number'));
  console.log('B advanced A to slide 2; B shows the notes, A does not');
  if (shots) {
    await a.screenshot({ path: `${shots}/a-present.png` });
    await b.screenshot({ path: `${shots}/b-remote.png` });
  }
  await a.keyboard.press('ArrowRight');
  await b.locator('.sl-remote').getByText('Slide 3 of 3').waitFor();
  console.log("A's arrow key moved B's remote to slide 3");
  await a.keyboard.press('Escape');
  await a.locator('.sl-show').waitFor({ state: 'detached' });
  await b.getByText('Looking for a presentation').waitFor();
  console.log('ending the presentation released the remote');

  // B reloads: the deck, title and image come from its durable store.
  await openSlides(b, 'slides-b');
  await b.locator('.sl-thumb').nth(1).getByText('Numbers that matter').waitFor();
  await b.locator('.sl-thumb').nth(1).locator('img').waitFor();
  console.log('after reload, B shows the deck and the cached image');
  if (shots) await a.screenshot({ path: `${shots}/a-editor.png` });
  assert.deepEqual(errors, []);
  console.log('no page errors');
} finally {
  await browser.close();
}
