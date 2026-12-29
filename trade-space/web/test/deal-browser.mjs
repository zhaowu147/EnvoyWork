// Run only against a disposable loopback service. No test routes or injected application state.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  origin: { type: 'string' }, reviewer: { type: 'string' }, out: { type: 'string' },
} });
if (Boolean(values.origin) !== Boolean(values.reviewer) || (values.origin &&
  (!/^http:\/\/127\.0\.0\.1:\d+$/.test(values.origin) || new URL(values.origin).origin !== values.origin ||
    !isAbsolute(values.reviewer)))) throw new Error('Supply a loopback origin and an absolute synthetic reviewer file together.');

const entry = process.env.PLAYWRIGHT_ENTRY;
const { chromium, webkit } = await import(entry ? pathToFileURL(entry).href : 'playwright');
const out = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), 'trade-simulation-screens-'));
if (values.out) await mkdir(out, { mode: 0o700 });
const scratch = await mkdtemp(join(tmpdir(), 'trade-simulation-'));
const escrowDir = join(scratch, 'ledger');
const desktop = { width: 1440, height: 900 };
const mobile = { width: 390, height: 844 };
const dialog = page => page.locator('dialog[open]');
const idle = page => page.locator('body:not([aria-busy])').waitFor();
const evidence = (root, value) => root.getByText(value, { exact: true }).first().waitFor();
const first = Buffer.from('Draft one\nCafé');
const second = Buffer.from('Revised translation\nCafé\n');
let { origin, reviewer } = values;
let service;
let engine;
let stage = 'setup';

async function open(browser, viewport, url = origin) {
  const page = await browser.newPage({ viewport, hasTouch: viewport.width < 600, acceptDownloads: true });
  page.setDefaultTimeout(6000);
  page.on('pageerror', () => { page.scriptError = true; });
  page.commands = [];
  page.on('request', request => {
    if (request.url() !== origin + '/v1/action') return;
    if (request.postData()?.includes('"privateKey"')) page.secretSent = true;
    page.commands.push(request.postDataJSON().action.op);
  });
  await page.goto(url);
  await idle(page);
  await evidence(page, 'Escrow simulation');
  return page;
}

async function click(page, name) {
  const scope = await dialog(page).count() ? dialog(page) : page;
  await scope.getByText(name, { exact: true }).and(scope.locator('button,summary')).first().click();
  await idle(page);
}

async function confirm(page, name) {
  await dialog(page).locator('input[required][type=checkbox]').check();
  await click(page, name);
}

async function shot(page, name) {
  await idle(page);
  const popup = Boolean(await dialog(page).count());
  const geometry = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    if (!d) window.scrollTo(0, 0);
    const controls = [...document.querySelectorAll('button, input:not([type=checkbox]), select, textarea')];
    return {
      overflow: document.documentElement.scrollWidth > innerWidth,
      clipped: Boolean(d && d.scrollWidth > d.clientWidth),
      small: controls.filter(el => el.getClientRects().length && el.getBoundingClientRect().height < 44).length,
    };
  });
  assert.deepEqual(geometry, { overflow: false, clipped: false, small: 0 });
  await page.screenshot({ path: join(out, `${engine}-${name}.png`), fullPage: !popup, animations: 'disabled' });
}

// Open a new confirmation at every size. Never reposition the dialog for the opening shot.
async function checkDecision(page, action, amount, name) {
  const initial = page.viewportSize();
  const sizes = [desktop, mobile, { width: 320, height: 640 }, { width: 844, height: 390 }];
  const views = [...sizes.filter(size => size.width !== initial.width), initial];
  for (const viewport of views) {
    stage = name + ' at ' + viewport.width;
    await page.setViewportSize(viewport);
    await click(page, action);
    const popup = dialog(page);
    const heading = popup.locator('h2');
    const payee = popup.locator('.address').first();
    const total = popup.locator('.decision-amount');
    assert.equal(await total.textContent(), amount);
    assert.equal(await heading.innerText(), action);
    assert.ok(await payee.innerText() === page.counterparty);
    await popup.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.ok(await popup.evaluate(el => el.scrollTop === 0 && document.activeElement === el.querySelector('h2')));
    const inside = element => element.evaluate(el => {
      const frame = el.closest('dialog').getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return rect.top >= Math.max(0, frame.top) && rect.bottom <= Math.min(innerHeight, frame.bottom);
    });
    assert.ok(await inside(heading) && await inside(total) && await inside(payee));
    await shot(page, name + '-' + viewport.width + '-top');
    const rect = await popup.boundingBox();
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await page.mouse.wheel(0, await popup.evaluate(el => el.scrollHeight));
    await page.waitForFunction(() => {
      const d = document.querySelector('dialog[open]');
      return d.scrollHeight - d.scrollTop - d.clientHeight < 2;
    });
    const consent = popup.locator('label.check');
    const words = await consent.innerText();
    assert.ok(words.includes(amount.match(/(?:USD|EUR) [\d,.]+$/)[0]));
    if (action === 'Release payment') {
      const delivery = await popup.locator('.submission h3').innerText();
      assert.ok(words.toLowerCase().includes(delivery.toLowerCase()));
    }
    assert.ok(await inside(consent) && await inside(popup.getByRole('checkbox')) &&
      await inside(popup.locator('button[type=submit]')));
    await shot(page, name + '-' + viewport.width + '-bottom');
    if (viewport !== initial) await click(page, 'Cancel');
  }
}

async function invite(browser, role, name) {
  const creator = await open(browser, engine === 'chrome' ? desktop : mobile);
  await click(creator, 'Create an address');
  await click(creator, 'New invitation');
  await creator.getByLabel('Space title').fill(name);
  await creator.getByLabel('Your role').selectOption(role);
  await confirm(creator, 'Create invitation');
  const invitation = await creator.getByLabel('Invitation link').inputValue();
  const peer = await open(browser, engine === 'chrome' ? mobile : desktop, invitation);
  await click(peer, 'Create an address');
  peer.counterparty = await peer.locator('main .address').first().innerText();
  await peer.getByRole('checkbox').check();
  await click(peer, 'Request entry as ' + (role === 'buyer' ? 'seller' : 'buyer'));
  await evidence(peer, 'Entry requested');
  const applying = await peer.locator('main .address').innerText();
  creator.counterparty = applying;
  await click(creator, 'Refresh');
  await click(creator, 'Review request');
  await evidence(dialog(creator), applying);
  await confirm(creator, 'Admit this person');
  await click(peer, 'Check admission');
  await click(creator, 'Agreement');
  await click(peer, 'Agreement');
  await evidence(peer, 'Discuss the terms');
  return role === 'buyer' ? { buyer: creator, seller: peer } : { buyer: peer, seller: creator };
}

async function file(page, name, buffer, update = false) {
  await click(page, 'Files');
  await click(page, update ? 'Add version' : 'New file');
  await dialog(page).locator('input[type=file]').setInputFiles({ name, buffer, mimeType: 'text/plain' });
  await click(page, update ? 'Upload version' : 'Upload file');
  await evidence(page, update ? 'Version 2 saved.' : 'Version 1 saved.');
  await click(page, 'Agreement');
}

async function proposal(page, custom) {
  await click(page, 'New proposal');
  const form = dialog(page);
  const terms = custom ? 'Illustration study' : 'Translate the attached draft. Keep the line breaks.';
  await form.getByLabel('Terms').fill(terms);
  await form.getByLabel('Price', { exact: true }).fill(custom ? '123.45' : '1000');
  if (custom) {
    await form.getByLabel('Currency').selectOption('EUR');
    await form.getByLabel('Escrow fee').selectOption('flat');
    await click(page, 'Fee split and payment options');
    await form.getByLabel('Escrow share (%)').fill('33.33');
    await form.getByLabel('Platform share (%)').fill('75');
    await form.getByLabel('Buyer pays by').selectOption('card');
    await form.getByLabel('Seller receives by').selectOption('fast');
  } else {
    await click(page, 'Include file versions');
    await form.getByLabel(/brief.txt/).check();
  }
  const before = page.commands.length;
  await click(page, 'Review proposal');
  assert.equal(page.commands.length, before);
  await evidence(form, custom ? 'EUR 127.85' : 'USD 1,011.00');
  await evidence(form, custom ? 'EUR 119.00' : 'USD 989.00');
  await shot(page, custom ? 'custom-price' : 'proposal');
  await confirm(page, 'Share proposal');
  await evidence(page, 'Proposal for review');
}

async function decide(page, name) {
  await click(page, name);
  await confirm(page, name);
}

async function inspectAsAgent(browser, buyer, ownerAddress) {
  stage = 'delegated inspection';
  const agent = await open(browser, mobile);
  await click(agent, 'Create an address');
  await click(agent, 'My address');
  const address = await agent.getByLabel('Current address').inputValue();
  await click(agent, 'Done');
  await click(buyer, 'People');
  await click(buyer, 'Grant access');
  await buyer.getByLabel('Agent’s trade address').fill(address);
  await click(buyer, 'Review access');
  await confirm(buyer, 'Grant this agent access');
  await click(agent, 'Open a space as an agent');
  await agent.getByLabel('Space link').fill(buyer.url());
  await agent.getByLabel('Owner’s trade address').fill(ownerAddress);
  await click(agent, 'Open as agent');
  await click(agent, 'Agreement');
  await evidence(agent, 'Read-only agreement record.');
  await evidence(agent, 'USD 1,011.00');
  assert.equal(await agent.locator('[data-do=deal]').count(), 0);
  await shot(agent, 'delegated-review');
  await click(buyer, 'Revoke access');
  await confirm(buyer, 'Revoke now');
  await click(agent, 'Refresh');
  await evidence(agent, 'Access ended');
  assert.ok(!agent.scriptError && !agent.secretSent);
  await agent.close();
  await click(buyer, 'Agreement');
}

async function fund(buyer, seller, journey) {
  await click(seller, 'Refresh');
  await decide(seller, 'Approve terms');
  await click(buyer, 'Refresh');
  await decide(buyer, 'Approve terms');
  await evidence(buyer, 'Ready for escrow');
  const total = journey === 'release' ? 'USD 1,011.00' : 'EUR 127.85';
  await checkDecision(buyer, 'Fund escrow', 'Hold in escrow ' + total, journey + '-fund');
  if (!service || journey !== 'release') return confirm(buyer, 'Fund escrow');

  // Only the private ledger created by this process can be taken temporarily offline.
  const parked = join(scratch, 'offline');
  await rename(escrowDir, parked);
  try {
    await confirm(buyer, 'Fund escrow');
    await evidence(buyer, 'Awaiting a receipt');
    assert.equal(await buyer.locator('[data-value=fund]').count(), 0);
    await shot(buyer, 'pending');
    await buyer.reload();
    await idle(buyer);
    await click(buyer, 'Agreement');
    await evidence(buyer, 'Awaiting a receipt');
  } finally {
    await rename(parked, escrowDir);
  }
  await decide(buyer, 'Check pending instruction');
  assert.equal(buyer.commands.filter(op => op === 'fund').length, 1);
}

async function submitDelivery(seller, correction) {
  await click(seller, correction ? 'Submit correction' : 'Submit delivery');
  const form = dialog(seller);
  await form.getByLabel('Delivery note').fill(correction ? 'Corrected version.' : 'First translation.');
  await click(seller, 'Include file versions');
  assert.equal(await form.getByLabel(/brief.txt/).count(), 0);
  await form.getByLabel(new RegExp('translation.txt · version ' + (correction ? 2 : 1))).check();
  await click(seller, 'Review delivery');
  await confirm(seller, 'Submit delivery');
}

async function releaseWithLostReply(buyer) {
  // Hold delivery of the actual response, then reload. Never inject a response.
  const session = await buyer.context().newCDPSession(buyer);
  await session.send('Fetch.enable', { patterns: [{ urlPattern: origin + '/v1/action', requestStage: 'Response' }] });
  let timer;
  try {
    const seen = new Promise(resolve => session.on('Fetch.requestPaused', event => {
      if (JSON.parse(event.request.postData).action.op === 'release') resolve(event.responseStatusCode);
      else session.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {});
    }));
    await dialog(buyer).getByRole('checkbox').check();
    await dialog(buyer).locator('button[type=submit]').click();
    const status = await Promise.race([seen, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('No response')), 6000);
    })]);
    assert.equal(status, 200);
    await buyer.reload({ waitUntil: 'commit' });
  } finally {
    clearTimeout(timer);
    await session.detach();
  }
  await buyer.waitForLoadState('load');
  await idle(buyer);
  await click(buyer, 'Check receipt');
  assert.equal(buyer.commands.filter(op => op === 'release').length, 1);
}

async function inspect(browser, link, refund) {
  stage = 'inspect';
  const review = await open(browser, engine === 'chrome' ? mobile : desktop);
  await click(review, 'Import a key');
  await dialog(review).locator('input[type=file]').setInputFiles(reviewer);
  await click(review, 'Check address');
  await click(review, 'Import this address');
  await evidence(review, 'Operator review');
  await review.goto(link);
  await evidence(review, 'Conversation');
  await click(review, 'Agreement');
  assert.equal(await review.locator('[data-do=deal]').count(), 0);
  await evidence(review, refund ? 'Buyer refunded' : 'Payment released');
  await click(review, refund ? 'Buyer refunded · EUR 127.85' : 'Payment released · USD 989.00');
  await shot(review, refund ? 'refund-receipt' : 'release-receipt');
  await click(review, 'History');
  if (!refund) {
    for (const [version, expected] of [[1, first], [2, second]]) {
      const record = review.locator('.entry').filter({ hasText: `Uploaded translation.txt · version ${version}` });
      const download = review.waitForEvent('download');
      await record.getByText('Download version ' + version).click();
      const result = await download;
      assert.ok((await readFile(await result.path())).equals(expected));
      await result.delete();
      await idle(review);
    }
  }
  await click(review, 'Audit');
  await evidence(review, 'Inspected agreement');
  if (!refund) await evidence(review, 'Retrieved file · version 2');
  await shot(review, refund ? 'refund-audit' : 'release-audit');
  return review;
}

async function finish(browser, buyer, seller, refund) {
  stage = 'read-only outcome';
  await click(seller, 'Refresh');
  await evidence(seller, refund ? 'Buyer refunded' : 'Payment released');
  await click(seller, 'Messages');
  assert.equal(await seller.locator('textarea').count(), 0);
  await click(seller, 'Files');
  assert.equal(await seller.locator('[data-do=upload]').count(), 0);
  await click(seller, 'People');
  await click(seller, 'Close space');
  await confirm(seller, 'Close permanently');
  await evidence(seller, 'Space closed permanently.');
  const review = await inspect(browser, buyer.url(), refund);
  for (const page of [review, seller, buyer]) {
    assert.ok(!page.scriptError && !page.secretSent);
    await page.close();
  }
}

async function normal(browser) {
  stage = 'admission';
  const { buyer, seller } = await invite(browser, 'buyer', 'Harbour translation');
  stage = 'terms';
  await file(buyer, 'brief.txt', Buffer.from('A private brief'));
  await proposal(buyer, false);
  await click(seller, 'Refresh');
  await click(seller, 'Approve terms');
  await click(buyer, 'Revise proposal');
  await dialog(buyer).getByLabel('Terms').fill('Translate the attached draft, including captions.');
  await click(buyer, 'Review proposal');
  await confirm(buyer, 'Share proposal');
  await confirm(seller, 'Approve terms');
  await evidence(dialog(seller), 'The agreement changed. Cancel, refresh and review the latest version before deciding.');
  await click(seller, 'Cancel');
  await shot(buyer, 'terms');
  await inspectAsAgent(browser, buyer, seller.counterparty);
  stage = 'coverage';
  await fund(buyer, seller, 'release');
  await evidence(buyer, 'Escrow funded');
  await click(seller, 'Refresh');
  await click(seller, 'People');
  assert.equal(await seller.locator('[data-do=close]').count(), 0);
  stage = 'delivery';
  await file(seller, 'translation.txt', first);
  await submitDelivery(seller, false);
  await click(buyer, 'Refresh');
  await click(buyer, 'Accept delivery');
  await file(seller, 'translation.txt', second, true);
  await submitDelivery(seller, true);
  await confirm(buyer, 'Accept delivery');
  await evidence(dialog(buyer), 'The agreement changed. Cancel, refresh and review the latest version before deciding.');
  await click(buyer, 'Cancel');
  await click(buyer, 'Refresh');
  await evidence(buyer, 'Corrected version.');
  await shot(buyer, 'delivery');
  stage = 'acceptance';
  await decide(buyer, 'Accept delivery');
  await evidence(buyer, 'Delivery accepted');
  assert.ok(!buyer.commands.includes('release'));
  stage = 'seller pauses during release confirmation';
  await click(buyer, 'Messages');
  const unsent = 'Please keep both versions.';
  await buyer.locator('[name=text]').fill(unsent);
  await click(buyer, 'Agreement');
  await click(buyer, 'Release payment');
  await dialog(buyer).getByRole('checkbox').check();
  await click(seller, 'Refresh');
  await hold(seller, 'Pause payment');
  await click(buyer, 'Release payment');
  await evidence(buyer, 'Payment paused');
  assert.match(await buyer.locator('#notice').innerText(), /Trade status changed.*not carried out/);
  assert.equal(await buyer.locator('dialog form, [data-value=release]').count(), 0);
  assert.ok(!buyer.commands.includes('release'));
  await shot(buyer, 'release-paused');
  await hold(seller, 'Remove my pause');
  await click(buyer, 'Refresh');
  stage = 'offline before authorization';
  await click(buyer, 'Release payment');
  await buyer.context().setOffline(true);
  try {
    await confirm(buyer, 'Release payment');
    await evidence(buyer, 'Check trade status');
    assert.match(await buyer.locator('#notice').innerText(), /not sent.*unavailable/);
    assert.ok(!buyer.commands.includes('release'));
    assert.equal(await buyer.locator('dialog form, [data-value=release]').count(), 0);
  } finally {
    await buyer.context().setOffline(false);
  }
  await click(buyer, 'Reload space');
  await click(buyer, 'Messages');
  assert.equal(await buyer.locator('[name=text]').inputValue(), unsent);
  await click(buyer, 'Agreement');
  await checkDecision(buyer, 'Release payment', 'Pay the seller USD 989.00', 'release-pay');
  assert.ok(!await dialog(buyer).getByRole('checkbox').isChecked());
  stage = 'release and recovery';
  if (engine === 'chrome') await releaseWithLostReply(buyer);
  else await confirm(buyer, 'Release payment');
  await evidence(buyer, 'Payment released');
  await finish(browser, buyer, seller, false);
}

async function hold(page, action) {
  await click(page, 'Pause and refund options');
  await decide(page, action);
}

async function refund(browser) {
  stage = 'custom proposal';
  const { buyer, seller } = await invite(browser, 'seller', 'Illustration study');
  await proposal(buyer, true);
  await fund(buyer, seller, 'refund');
  await evidence(buyer, 'Escrow funded');
  stage = 'independent pauses';
  await hold(buyer, 'Pause payment');
  await click(seller, 'Refresh');
  await hold(seller, 'Pause payment');
  await click(buyer, 'Refresh');
  await hold(buyer, 'Remove my pause');
  await evidence(buyer, 'Paused by Seller');
  stage = 'mutual full refund';
  await hold(buyer, 'Request full refund');
  await decide(buyer, 'Withdraw request');
  await hold(buyer, 'Request full refund');
  await click(seller, 'Refresh');
  await shot(seller, 'paused-refund');
  await checkDecision(seller, 'Confirm full refund', 'Return to the buyer EUR 127.85', 'refund-return');
  await confirm(seller, 'Confirm full refund');
  await evidence(seller, 'Buyer refunded');
  await finish(browser, buyer, seller, true);
}

try {
  if (!origin) {
    const { generateIdentity } = await import('../../protocol/client.mjs');
    const { start } = await import('../../gateway/index.mjs');
    const key = await generateIdentity();
    reviewer = join(scratch, 'reviewer.json');
    await writeFile(reviewer, JSON.stringify(key), { flag: 'wx', mode: 0o600 });
    service = await start({ mode: 'create', dir: join(scratch, 'space'), reviewer: key.address, escrowDir, port: 0 });
    origin = service.origin;
  }
  for (engine of ['chrome', 'webkit']) {
    const browser = engine === 'chrome' ? await chromium.launch({ channel: 'chrome' }) : await webkit.launch();
    try {
      await normal(browser);
      await refund(browser);
      console.log(`${engine} ${browser.version()} passed · release, refund${service ? ', pending recovery' : ''}`);
    } finally {
      await browser.close();
    }
  }
  console.log('Screenshots saved in ' + out);
} catch (error) {
  const lines = [...(error.stack || '').matchAll(/deal-browser\.mjs:(\d+):/g)].map(m => m[1]);
  console.error(`Failed in ${engine || 'setup'} at ${stage} (lines ${lines.join(', ') || 'unknown'}).`);
  process.exitCode = 1;
} finally {
  await service?.close();
  await rm(scratch, { recursive: true, force: true });
}
