// Real, isolated browser profiles. Never use a live store or a personal reviewer key.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values } = parseArgs({ options: {
  origin: { type: 'string' }, reviewer: { type: 'string' }, out: { type: 'string' },
} });
if (Boolean(values.origin) !== Boolean(values.reviewer) ||
    (values.origin && (!/^http:\/\/127\.0\.0\.1:\d+$/.test(values.origin) ||
      new URL(values.origin).origin !== values.origin || !isAbsolute(values.reviewer)))) {
  throw new Error('Provide both a loopback origin and an absolute synthetic reviewer file, or neither.');
}
const toolkit = process.env.PLAYWRIGHT_ENTRY;
const { chromium, webkit } = await import(toolkit ? pathToFileURL(toolkit).href : 'playwright');
const out = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), 'trade-screens-'));
if (values.out) await mkdir(out, { mode: 0o700 });
const scratch = await mkdtemp(join(tmpdir(), 'trade-browser-'));
const desktop = { width: 1440, height: 900 };
const mobile = { width: 390, height: 844 };
const original = Buffer.from([0, 254, 32, 13, 10, 8, 255]);
const revised = Buffer.from('Second revision\nCafé · 漢字\n');
const note = 'The label reads <draft> & “review”.\n  Keep the line break.';
const ready = page => page.locator('body:not([aria-busy])').waitFor();
const text = (page, value) => page.getByText(value, { exact: true }).first().waitFor();
const within = page => page.locator('dialog[open]');
let stage;
let service;
let origin = values.origin;
let reviewer = values.reviewer;
let engine;

async function click(page, name) {
  const parent = await within(page).count() ? within(page) : page;
  await parent.getByText(name, { exact: true }).first().click();
  await ready(page);
}

async function checked(page) {
  const parent = await within(page).count() ? within(page) : page;
  await parent.getByRole('checkbox').check();
}

async function shot(page, name) {
  await ready(page);
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  const layout = await page.evaluate(() => {
    const controls = [...document.querySelectorAll('button, a, textarea, select')].filter(el => el.getClientRects().length);
    const brand = document.querySelector('.brand').getBoundingClientRect();
    const account = document.querySelector('.account').getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth - innerWidth,
      tooSmall: controls.filter(el => el.getBoundingClientRect().height < 44).length,
      dialogOverflow: [...document.querySelectorAll('dialog[open]')].some(el => el.scrollWidth > el.clientWidth),
      badHeader: Boolean(account.width && (account.left < brand.right || Math.abs(brand.top - account.top) > 1)),
    };
  });
  assert.deepEqual(layout, { overflow: 0, tooSmall: 0, dialogOverflow: false, badHeader: false });
  await page.screenshot({
    path: join(out, `${engine}-${name}.png`),
    fullPage: page.viewportSize().height > 480 && !await within(page).count(),
    animations: 'disabled',
  });
}

async function interruptAfterCommit(page) {
  // Pause delivery of the real response, then navigate away before the page
  // can consume it. No request, response or application state is substituted.
  const devtools = await page.context().newCDPSession(page);
  const paused = new Promise(resolve => devtools.once('Fetch.requestPaused', resolve));
  await devtools.send('Fetch.enable', {
    patterns: [{ urlPattern: origin + '/v1/action', requestStage: 'Response' }],
  });
  let timer;
  try {
    await page.getByText('Retry the same request', { exact: true }).click();
    const actual = await Promise.race([paused, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('No response')), 5000);
    })]);
    assert.equal(actual.responseStatusCode, 200);
    await page.reload({ waitUntil: 'commit' });
  } finally {
    clearTimeout(timer);
    await devtools.detach();
  }
  await page.waitForLoadState('load');
  await ready(page);
  await text(page, 'Check receipt');
  await shot(page, 'recovery');
  await click(page, 'Check receipt');
}

async function inspectInvitation(page) {
  const viewport = page.viewportSize();
  for (const [width, height] of [[320, 640], [844, 390]]) {
    await page.setViewportSize({ width, height });
    await shot(page, 'invitation-' + width);
    const visible = await page.locator('main .address').first().evaluate(el => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const rect = el.getBoundingClientRect();
      const mast = document.querySelector('header').getBoundingClientRect();
      return rect.top >= Math.max(0, mast.bottom) && rect.bottom <= innerHeight;
    });
    assert.ok(visible);
  }
  await page.setViewportSize(viewport);
}

async function open(browser, viewport, url = origin) {
  const page = await browser.newPage({ viewport, acceptDownloads: true, hasTouch: viewport.width < 600 });
  page.setDefaultTimeout(5000);
  page.on('pageerror', () => { page.scriptError = true; });
  page.on('request', request => {
    if (request.url() === origin + '/v1/action' && request.postData()?.includes('"privateKey"')) page.secretSent = true;
  });
  await page.goto(url);
  await ready(page);
  return page;
}

async function currentAddress(page) {
  await click(page, 'My address');
  const result = await page.getByLabel('Current address').inputValue();
  assert.match(result, /^trade1_[A-Za-z0-9_-]{43}$/);
  await click(page, 'Done');
  return result;
}

async function upload(page, version, buffer) {
  await click(page, version === 1 ? 'New file' : 'Add version');
  await within(page).locator('input[type=file]').setInputFiles({
    name: 'sample.bin', mimeType: 'application/octet-stream', buffer,
  });
  await click(page, version === 1 ? 'Upload file' : 'Upload version');
  await text(page, `Version ${version} saved.`);
}

async function verifyDownload(page, version, expected) {
  const download = page.waitForEvent('download');
  await click(page, 'Download version ' + version);
  const result = await download;
  assert.equal(result.suggestedFilename(), 'sample.bin');
  assert.ok((await readFile(await result.path())).equals(expected));
  await result.delete();
}

async function journey(browser, creatorRole, large, small) {
  stage = 'sign in';
  const title = 'Harbour sketches ' + crypto.randomUUID().slice(0, 8);
  const creator = await open(browser, large);
  await shot(creator, '01-sign-in');
  await click(creator, 'Create an address');
  await text(creator, 'Your spaces');
  const creatorKey = await currentAddress(creator);
  await creator.reload();
  await ready(creator);
  assert.equal(await currentAddress(creator), creatorKey);
  await shot(creator, '02-spaces');

  stage = 'create and recover';
  await click(creator, 'New invitation');
  await creator.getByLabel('Space title').fill(title);
  await creator.getByLabel('Your role').selectOption(creatorRole);
  await checked(creator);
  await shot(creator, '03-create');
  // Disconnect the browser, then check the missing receipt on the real server.
  // A second send requires a deliberate click and the identical original packet.
  const attempts = [];
  creator.on('request', req => {
    if (req.url() === origin + '/v1/action' && req.postDataJSON()?.action?.op === 'create') {
      attempts.push(req.postData());
    }
  });
  if (engine === 'chrome') await creator.context().setOffline(true);
  await click(creator, 'Create invitation');
  if (engine === 'chrome') {
    await text(creator, 'Check receipt');
    await creator.context().setOffline(false);
    await click(creator, 'Check receipt');
    await interruptAfterCommit(creator);
    assert.equal(attempts.length, 2);
    assert.ok(attempts[0] === attempts[1]);
  }
  const invite = await creator.getByLabel('Invitation link').inputValue();
  const link = creator.url();
  assert.equal(invite.replace('#invite=', '#space='), link);
  await shot(creator, '04-waiting');

  stage = 'request without access';
  const guest = await open(browser, small, invite);
  await click(guest, 'Create an address');
  const guestKey = await currentAddress(guest);
  assert.notEqual(creatorKey, guestKey);
  await text(guest, creatorKey);
  assert.equal(await guest.getByText(title).count(), 0);
  await inspectInvitation(guest);
  await checked(guest);
  await shot(guest, '05-invitation');
  await click(guest, 'Request entry as ' + (creatorRole === 'buyer' ? 'seller' : 'buyer'));
  await click(guest, 'Check admission');
  await text(guest, 'Entry requested');
  assert.equal(await guest.locator('textarea').count(), 0);
  await shot(guest, '06-request');

  stage = 'verify and admit';
  await click(creator, 'Refresh');
  await text(creator, guestKey);
  await click(creator, 'Review request');
  await text(within(creator), guestKey);
  await click(creator, 'Admit this person');
  assert.equal(await within(creator).count(), 1);
  await checked(creator);
  await shot(creator, '07-admission');
  await click(creator, 'Admit this person');
  await click(guest, 'Check admission');
  await text(guest, title);
  await guest.locator('textarea').fill(note);
  await click(guest, 'Send message');
  await click(creator, 'Refresh');
  assert.equal(await creator.locator('.record').textContent(), note);
  await shot(creator, '08-messages');

  stage = 'immutable revisions';
  await click(creator, 'Files');
  await click(creator, 'New file');
  await within(creator).locator('input[type=file]').setInputFiles({
    name: 'too-large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1048577),
  });
  await click(creator, 'Upload file');
  await text(creator, 'Choose a nonempty file of at most 1 MiB.');
  await click(creator, 'Cancel');
  await upload(creator, 1, original);
  await click(guest, 'Refresh');
  await click(guest, 'Files');
  await upload(guest, 2, revised);
  // The creator still sees version one. A stale base must not overwrite version two.
  await click(creator, 'Add version');
  await within(creator).locator('input[type=file]').setInputFiles({
    name: 'stale.bin', mimeType: 'application/octet-stream', buffer: original,
  });
  await click(creator, 'Upload version');
  await text(creator, 'The space has changed or this action was already taken. Refresh before continuing.');
  await click(creator, 'Cancel');
  await verifyDownload(guest, 1, original);
  await verifyDownload(guest, 2, revised);
  await shot(guest, '09-files');

  stage = 'agent grant';
  const agent = await open(browser, small);
  await click(agent, 'Create an address');
  const agentKey = await currentAddress(agent);
  await click(creator, 'Refresh');
  await click(creator, 'People');
  await click(creator, 'Grant access');
  await creator.getByLabel('Agent’s trade address').fill(agentKey);
  await click(creator, 'Review access');
  await checked(creator);
  await click(creator, 'Grant this agent access');
  await shot(creator, '10-grants');
  await click(agent, 'Open a space as an agent');
  await agent.getByLabel('Space link').fill(link);
  await agent.getByLabel('Owner’s trade address').fill(creatorKey);
  await click(agent, 'Open as agent');
  await agent.locator('textarea').fill('A note from the agent.');
  await click(agent, 'Send message');
  await click(agent, 'People');
  assert.equal(await agent.getByText('Close space').count(), 0);
  await click(creator, 'Revoke access');
  await checked(creator);
  await click(creator, 'Revoke now');
  await click(agent, 'Refresh');
  await text(agent, 'Access ended');

  stage = 'closure';
  await click(guest, 'Refresh');
  await click(guest, 'History');
  await text(guest, 'A note from the agent.');
  await shot(guest, '11-history');
  await click(guest, 'People');
  await click(guest, 'Close space');
  await checked(guest);
  await click(guest, 'Close permanently');
  await click(creator, 'Refresh');
  await click(creator, 'Files');
  assert.equal(await creator.locator('[data-do=upload]').count(), 0);
  await verifyDownload(creator, 1, original);
  await shot(creator, '12-closed');

  stage = 'reviewer sign in';
  const review = await open(browser, small);
  await click(review, 'Import a key');
  await within(review).locator('input[type=file]').setInputFiles(reviewer);
  await click(review, 'Check address');
  await text(review, 'Save this address?');
  await click(review, 'Import this address');
  await text(review, 'Operator review');
  assert.equal(await review.locator('[data-do=create]').count(), 0);
  await review.goto(link);
  await text(review, 'Conversation');
  await click(review, 'Files');
  await verifyDownload(review, 1, original);
  await verifyDownload(review, 2, revised);
  await click(review, 'People');
  assert.equal(await review.locator('[data-do=grant], [data-do=close]').count(), 0);
  await click(review, 'Audit');
  await text(review, 'Retrieved file · version 1');
  await text(review, 'Retrieved file · version 2');
  await shot(review, '13-audit');

  stage = 'sign out and forget';
  await click(review, 'My address');
  await click(review, 'Switch address');
  await click(review, 'Use this address');
  await text(review, 'Operator review');
  await click(review, 'My address');
  await click(review, 'Forget this address');
  await checked(review);
  await click(review, 'Remove local key');
  await text(review, 'A space for two.');
  assert.equal(await review.getByText('Use this address').count(), 0);
  for (const page of [review, guest, agent, creator]) {
    assert.ok(!page.scriptError && !page.secretSent);
  }
}

try {
  if (!origin) {
    const { generateIdentity } = await import('../../protocol/client.mjs');
    const { start } = await import('../../gateway/index.mjs');
    const key = await generateIdentity();
    reviewer = join(scratch, 'reviewer.json');
    await writeFile(reviewer, JSON.stringify(key), { flag: 'wx', mode: 0o600 });
    service = await start({ mode: 'create', reviewer: key.address, dir: join(scratch, 'state'), port: 0 });
    origin = service.origin;
  }
  for (const kind of ['chrome', 'webkit']) {
    engine = kind;
    const browser = kind === 'chrome' ? await chromium.launch({ channel: 'chrome' }) : await webkit.launch();
    try {
      if (kind === 'chrome') await journey(browser, 'buyer', desktop, mobile);
      else await journey(browser, 'seller', mobile, desktop);
      console.log(kind + ' ' + browser.version() + ' passed');
    } finally {
      await browser.close();
    }
  }
  console.log('Screenshots saved in ' + out);
} catch (error) {
  // Browser exceptions may contain request data. Report only the phase and test line.
  const lines = [...(error.stack || '').matchAll(/browser\.mjs:(\d+):/g)].map(m => m[1]);
  console.error(`Failed in ${engine || 'setup'} at ${stage || 'startup'} (lines ${lines.join(', ') || 'unknown'}).`);
  process.exitCode = 1;
} finally {
  await service?.close();
  await rm(scratch, { recursive: true, force: true });
}
