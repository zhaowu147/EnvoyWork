// Run only against a disposable loopback service. No test routes or injected application state.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  origin: { type: 'string' }, reviewer: { type: 'string' }, arbitrator: { type: 'string' }, out: { type: 'string' },
} });
if (values.origin || values.reviewer || values.arbitrator) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(values.origin) || new URL(values.origin).origin !== values.origin ||
      !isAbsolute(values.reviewer || '') || !isAbsolute(values.arbitrator || '') || values.reviewer === values.arbitrator) {
    throw new Error('Supply one loopback origin and two separate absolute synthetic role files.');
  }
}

const entry = process.env.PLAYWRIGHT_ENTRY;
const { chromium, webkit } = await import(entry ? pathToFileURL(entry).href : 'playwright');
const scratch = await mkdtemp(join(tmpdir(), 'trade-decision-'));
const out = values.out ? resolve(values.out) : join(scratch, 'screens');
const escrowDir = join(scratch, 'ledger');
const desktop = { width: 1440, height: 900 };
const mobile = { width: 390, height: 844 };
const dialog = page => page.locator('dialog[open]');
const idle = page => page.locator('body:not([aria-busy])').waitFor();
const evidence = (root, value) => root.getByText(value, { exact: true }).first().waitFor();
const first = Buffer.from('Draft one\nCafé');
const second = Buffer.from('Revised translation\n');
let { origin, reviewer, arbitrator } = values;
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
    page.commands.push(request.postDataJSON().action);
  });
  await page.goto(url);
  await idle(page);
  await evidence(page, 'Escrow simulation');
  assert.match(await page.locator('.simulation').innerText(), /trade-3\.5/);
  return page;
}

async function click(page, name) {
  const scope = await dialog(page).count() ? dialog(page) : page;
  await scope.getByText(name, { exact: true }).and(scope.locator('button,summary')).first().click();
  await idle(page);
}

async function confirm(page, name) {
  for (const box of await dialog(page).getByRole('checkbox').all()) await box.check();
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
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({ path: join(out, `${engine}-${name}.png`), fullPage: !popup, animations: 'disabled' });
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
  if (role === 'buyer') {
    await peer.setViewportSize(narrow);
    await shot(peer, 'invitation-320');
    assert.ok(await peer.getByRole('checkbox').evaluate(el => el.getBoundingClientRect().top < 1080));
    await peer.setViewportSize(engine === 'chrome' ? mobile : desktop);
  }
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
  if (update) {
    await page.locator('#panel article').filter({ hasText: name }).getByText('Add version', { exact: true }).click();
    await idle(page);
  } else await click(page, 'New file');
  await dialog(page).locator('input[type=file]').setInputFiles({ name, buffer, mimeType: 'text/plain' });
  await click(page, update ? 'Upload version' : 'Upload file');
  await evidence(page, update ? 'Version 2 saved.' : 'Version 1 saved.');
  await click(page, 'Agreement');
}

async function decide(page, name) {
  await click(page, name);
  await confirm(page, name);
}


const narrow = { width: 320, height: 640 };
const landscape = { width: 844, height: 390 };
const absent = async (page, selector) => assert.equal(await page.locator(selector).count(), 0);
const requests = (page, op) => page.commands.filter(a => a.op === op);

async function signIn(browser, key, title, size) {
  const page = await open(browser, size);
  await click(page, 'Import a key');
  await dialog(page).locator('input[type=file]').setInputFiles(key);
  await click(page, 'Check address');
  await click(page, 'Import this address');
  await evidence(page, title);
  await absent(page, '[data-do=create]');
  return page;
}

async function revisions(seller) {
  for (const [version, buffer] of [[1, first], [2, second]]) {
    await file(seller, 'translation.txt', buffer, version === 2);
    await click(seller, version === 1 ? 'Submit delivery' : 'Submit correction');
    await dialog(seller).getByLabel('Delivery note').fill('Translation ' + version);
    await click(seller, 'Include file versions');
    await dialog(seller).getByLabel('translation.txt · version ' + version).check();
    await click(seller, 'Review delivery');
    await confirm(seller, 'Submit delivery');
  }
}

async function checkAmounts(page, name, expected) {
  const form = dialog(page);
  await form.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.ok(await form.evaluate(el => el.scrollTop === 0 && document.activeElement === el.querySelector('h2')));
  const amounts = form.locator('.decision-amount strong');
  assert.deepEqual(await amounts.allTextContents(), expected);
  assert.ok(await amounts.evaluateAll(nodes => nodes.every(n => {
    const rect = n.getBoundingClientRect();
    const popup = n.closest('dialog').getBoundingClientRect();
    return rect.top >= Math.max(popup.top, 0) && rect.bottom <= Math.min(innerHeight, popup.bottom);
  })));
  await shot(page, name + '-top');
  const rect = await form.boundingBox();
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.wheel(0, await form.evaluate(el => el.scrollHeight));
  await page.waitForFunction(() => {
    const el = document.querySelector('dialog[open]');
    return el.scrollHeight - el.scrollTop - el.clientHeight < 2;
  });
  const text = await form.locator('label.check').last().innerText();
  for (const amount of expected) assert.ok(text.includes(amount));
  assert.ok(await form.locator('label.check').last().evaluate(el => {
    const popup = el.closest('dialog');
    return el.getBoundingClientRect().top >= popup.getBoundingClientRect().top &&
      popup.querySelector('button[type=submit]').getBoundingClientRect().bottom <= popup.getBoundingClientRect().bottom;
  }));
  await shot(page, name + '-bottom');
}


async function fund(buyer, seller, revise) {
  stage = 'quote and approval';
  if (revise) await file(buyer, 'brief.txt', Buffer.from('Follow the sample and translate both paragraphs.'));
  await click(buyer, 'New proposal');
  const form = dialog(buyer);
  await form.getByLabel('Terms').fill('Translate both paragraphs.');
  if (revise) {
    await click(buyer, 'Include file versions');
    await form.getByLabel('brief.txt · version 1').check();
  }
  const price = form.getByLabel('Price', { exact: true });
  await price.fill('2');
  await evidence(form, 'Unavailable');
  await price.fill('5');
  assert.deepEqual(await form.locator('td').allTextContents(),
    ['6.05', '8.50', '3.95', '1.50', '2.10', '7.00', '42%', '140%']);
  await price.fill('100');
  assert.deepEqual(await form.locator('td').allTextContents(),
    ['102.00', '103.50', '98.00', '96.50', '4.00', '7.00', '4%', '7%']);
  await click(buyer, 'Review proposal');
  await confirm(buyer, 'Share proposal');
  await click(buyer, 'Save a private backup');
  await click(buyer, 'Cancel');
  await click(buyer, 'Skip reminder');
  if (revise) {
    await click(seller, 'Refresh');
    await click(seller, 'Revise proposal');
    await dialog(seller).getByLabel('Terms').fill('Translate both paragraphs, including the café description.');
    await click(seller, 'Review proposal');
    await confirm(seller, 'Share proposal');
  }
  for (const page of [seller, buyer]) {
    await click(page, 'Refresh');
    if (page === buyer) await absent(page, '#backup-reminder');
    await click(page, 'Approve terms');
    await evidence(dialog(page), 'One human decision');
    assert.match(await dialog(page).innerText(), /Funding reserves one seller upload/);
    if (revise && page === seller) {
      await dialog(page).locator('.plans').scrollIntoViewIfNeeded();
      await shot(page, 'compare-plans');
    }
    await confirm(page, 'Approve terms');
  }
  await decide(buyer, 'Fund escrow');
  await evidence(buyer, 'Escrow funded');
  await click(seller, 'Refresh');
  assert.match(await seller.locator('#panel').innerText(), /reserved for the seller/);
}

async function downloadVersion(page, number, expected) {
  const download = page.waitForEvent('download');
  await click(page, 'Download version ' + number);
  const result = await download;
  assert.ok((await readFile(await result.path())).equals(expected));
  await result.delete();
}

const finalNote = 'The café paragraph is still in revision.';
async function currentFile(buyer, seller) {
  stage = 'two versions';
  await revisions(seller);
  await click(seller, 'History');
  const item = await seller.locator('#panel .entry').last().locator('.small').first().innerText();
  let sequence = Number(/^#(\d+)/.exec(item)[1]);
  await click(seller, 'Messages');
  for (const n of [39, 40, 41, 109]) {
    stage = 'current activity at ' + n;
    while (sequence < n) {
      sequence++;
      await seller.locator('textarea[name=text]').fill(sequence === 109 ? finalNote : 'Translation progress ' + sequence);
      await click(seller, 'Send message');
      stage = 'posting message ' + sequence;
      await seller.locator('#panel .entry small').first().filter({ hasText: '#' + sequence + ' ' }).waitFor();
    }
    const start = buyer.commands.length;
    await buyer.reload();
    await idle(buyer);
    await evidence(buyer, 'Review the delivery');
    await evidence(buyer.locator('.submission'), 'translation.txt · version 2');
    await evidence(buyer, 'Pause payment');
    await evidence(buyer, 'Accept delivery');
    assert.deepEqual(buyer.commands.slice(start).map(a => a.op), ['recent', 'deal', 'refer']);
    assert.deepEqual(buyer.commands.at(-1).files.map(item => item.version), [1, 2]);
    await click(buyer, 'Files');
    await downloadVersion(buyer, 2, second);
    await absent(buyer, '[data-do=more]');
  }
  stage = 'interrupted reference lookup';
  const path = origin + '/v1/action';
  const disconnect = route => route.request().postDataJSON().action.op === 'refer' ? route.abort() : route.continue();
  await buyer.route(path, disconnect);
  try {
    await buyer.reload();
    await idle(buyer);
    await evidence(buyer, 'Pause payment');
    await absent(buyer, '[data-value=accept]');
    await evidence(buyer, 'Some entries could not be verified. Refresh before accepting a delivery or making a decision.');
  } finally {
    await buyer.unroute(path, disconnect);
  }
  await click(buyer, 'Refresh');
  await evidence(buyer, 'Accept delivery');
  await click(buyer, 'Files');
  await shot(buyer, 'current-file');
  await buyer.locator('.row').filter({ hasText: 'Version 2 · translation.txt' }).getByText('Cite', { exact: true }).click();
  await idle(buyer);
  await click(buyer, 'Load older events');
  assert.ok(requests(buyer, 'recent').at(-1).before > 0);
  await evidence(buyer, 'Remove citation');
  await click(buyer, 'Messages');
  await buyer.locator('.entry').filter({ hasText: finalNote }).getByText('Cite', { exact: true }).click();
  await idle(buyer);
  await click(buyer, 'Agreement');
  await decide(buyer, 'Pause payment');
  await evidence(buyer, 'Payment paused');
  await click(buyer, 'Case');
}

async function statement(page, action, reason, chosen = false) {
  stage = action;
  await click(page, action);
  const form = dialog(page);
  await form.getByLabel('Reason').fill(reason);
  if (action === 'Record decision') await form.getByLabel('Seller share (%)').fill('60');
  if (chosen) {
    assert.equal(await form.locator('input:checked').count(), 2);
    await form.getByText('Choose evidence', { exact: true }).scrollIntoViewIfNeeded();
    await shot(page, 'citations');
  }
  await click(page, 'Review details');
  await evidence(form, reason);
  if (chosen) {
    const items = form.locator('.citation');
    assert.match(await items.filter({ hasText: 'translation.txt' }).innerText(), /translation\.txt · version 2[\s\S]*Seller/);
    assert.match(await items.filter({ hasText: finalNote }).innerText(), /Seller[\s\S]*café paragraph is still/);
    await click(page, 'Edit draft');
    assert.equal(await form.getByLabel('Reason').inputValue(), reason);
    assert.equal(await form.locator('input:checked').count(), 2);
    await click(page, 'Review details');
  }
  if (action === 'Record decision') await checkAmounts(page, 'ruling', ['USD 40.80', 'USD 58.80']);
  await confirm(page, action);
  await absent(page, 'dialog[open]');
}

async function humanReview(buyer, seller, judge) {
  stage = 'referral';
  const link = 'a[href="/' + new URL(buyer.url()).hash + '"]';
  await click(judge, 'Refresh');
  await absent(judge, link);
  await statement(buyer, 'Open a case', 'The café description is missing.', true);
  await evidence(buyer, 'Waiting for an answer');
  assert.match(await buyer.locator('#panel').innerText(), /Answer window ends .*left at last check/);
  await click(judge, 'Refresh');
  await judge.locator(link).click();
  await evidence(judge, 'Waiting for an answer');
  await absent(judge, '[data-do=case], #tab-Audit');
  await click(judge, 'Files');
  await absent(judge, '[data-do=upload]');
  await downloadVersion(judge, 2, second);
  await click(seller, 'Refresh');
  await click(seller, 'Case');
  await statement(seller, 'Answer case', 'The first paragraph is complete. Please account for it.');
  await absent(seller, '[data-value=answer]');
  await click(judge, 'Refresh');
  await click(judge, 'Case');
  await evidence(judge, 'Ready for a decision');
  await evidence(judge.locator('.basis'), 'brief.txt · version 1');
  await evidence(judge.locator('.basis'), 'translation.txt · version 2');
  await shot(judge, 'terms-and-delivery');
  const pinned = (await judge.locator('.basis h3').allTextContents()).map(text => Number(text.split('#')[1]));
  await statement(judge, 'Record decision', 'The approved scope includes both paragraphs. Only the first is complete.');
  await evidence(judge, 'Decision recorded');
  await absent(judge, '[data-do=case], [data-do=deal]');
  assert.equal(requests(judge, 'decide').length, 1);
  const signed = requests(judge, 'decide')[0];
  assert.deepEqual(signed.evidence, pinned);
  assert.ok(signed.answer > 0);
}

async function execute(buyer, seller) {
  stage = 'decline and execute';
  await click(buyer, 'Refresh');
  await click(buyer, 'Agreement');
  await click(buyer, 'Refund options');
  await decide(buyer, 'Request full refund');
  await click(buyer, 'Case');
  await evidence(buyer, 'Withdraw request');
  await absent(buyer, '[data-value=execute], [data-value=decline]');
  await click(seller, 'Refresh');
  await evidence(seller, 'Confirm full refund');
  const label = 'Decline refund and execute';
  for (const size of [desktop, mobile, landscape, narrow]) {
    stage = 'execution at ' + size.width;
    await seller.setViewportSize(size);
    await click(seller, label);
    await checkAmounts(seller, 'execute-' + size.width, ['USD 40.80', 'USD 58.80']);
    if (size !== narrow) await click(seller, 'Cancel');
  }
  const boxes = dialog(seller).getByRole('checkbox');
  assert.equal(await boxes.count(), 2);
  await boxes.last().check();
  await click(seller, label);
  assert.equal(requests(seller, 'execute').length, 0);
  if (service) {
    stage = 'pending execution';
    const parked = join(scratch, 'offline');
    await rename(escrowDir, parked);
    try {
      await confirm(seller, label);
      await evidence(seller, 'Awaiting a receipt');
      await seller.reload();
      await idle(seller);
      await evidence(seller, 'Awaiting a receipt');
      await absent(seller, '[data-value=execute], [data-do=receipts]');
      await shot(seller, 'pending');
    } finally {
      await rename(parked, escrowDir);
    }
    await decide(seller, 'Check pending instruction');
  } else await confirm(seller, label);
  await evidence(seller, 'Decision executed');
  assert.equal(requests(seller, 'execute').length, 1);
  assert.ok(requests(seller, 'execute')[0].decline > 0);
}

async function offline(page) {
  stage = 'offline CLI check';
  await click(page, 'Agreement');
  const download = page.waitForEvent('download');
  await click(page, 'Save receipt copy');
  const result = await download;
  const bytes = await readFile(await result.path());
  await result.delete();
  const digest = await dialog(page).locator('.address').innerText();
  const file = join(out, engine + '-receipt.json');
  await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
  const checked = JSON.parse(execFileSync(process.execPath, [cli, 'show-receipts', '--input', file, '--digest', digest],
    { stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.ok(checked.ok && !checked.result.authenticated && checked.result.rules === 'trade-3.5');
  const receipts = checked.result.receipts;
  assert.deepEqual(receipts.map(r => r.op), ['fund', 'execute']);
  assert.equal(receipts[1].allocation.buyerReturn, 4080);
  assert.equal(receipts[1].allocation.sellerReturn, 5880);
  assert.ok(!bytes.toString().includes('trade1_') && bytes.at(-1) === 10);
  await shot(page, 'offline-copy');
  await click(page, 'Done');
}

async function journey(browser) {
  stage = 'invitation';
  const { buyer, seller } = await invite(browser, 'buyer', 'Harbour translation');
  const judge = await signIn(browser, arbitrator, 'Referred cases', engine === 'chrome' ? desktop : mobile);
  const review = await signIn(browser, reviewer, 'Operator review', mobile);
  await fund(buyer, seller, true);
  await currentFile(buyer, seller);
  await humanReview(buyer, seller, judge);
  await execute(buyer, seller);
  await offline(seller);
  stage = 'closed review';
  await click(buyer, 'Refresh');
  await click(buyer, 'People');
  await click(buyer, 'Close space');
  await confirm(buyer, 'Close permanently');
  await evidence(buyer, 'Space closed permanently.');
  await review.goto(buyer.url());
  await idle(review);
  await click(review, 'Case');
  await absent(review, '[data-do=case], [data-do=deal]');
  await evidence(review, 'Decision executed');
  await click(review, 'Audit');
  await evidence(review, 'Retrieved file · version 2');
  await buyer.goto(origin);
  await idle(buyer);
  await evidence(buyer, 'Decision executed · Space closed');
  await shot(buyer, 'list');
  for (const page of [buyer, seller, judge, review]) {
    assert.ok(!page.secretSent && !page.scriptError);
    for (const action of ['mediate', 'respond', 'deposit', 'rule']) assert.equal(requests(page, action).length, 0);
    await page.close();
  }
}

async function refund(browser) {
  stage = 'seller invitation';
  const { buyer, seller } = await invite(browser, 'seller', 'Harbour revision');
  await fund(buyer, seller, false);
  await click(seller, 'Case');
  await statement(seller, 'Open a case', 'Please check the scope before delivery.');
  await decide(seller, 'Withdraw case');
  await evidence(seller, 'Case withdrawn');
  await click(seller, 'Agreement');
  await decide(seller, 'Request full refund');
  await click(buyer, 'Refresh');
  await decide(buyer, 'Confirm full refund');
  await evidence(buyer, 'Buyer refunded');
  for (const page of [buyer, seller]) {
    assert.ok(!page.secretSent && !page.scriptError);
    await page.close();
  }
}


try {
  await mkdir(out, { mode: 0o700 });
  if (!origin) {
    const { generateIdentity } = await import('../../protocol/client.mjs');
    const { start } = await import('../../gateway/index.mjs');
    const make = async name => {
      const key = await generateIdentity();
      const file = join(scratch, name + '.json');
      await writeFile(file, JSON.stringify(key), { flag: 'wx', mode: 0o600 });
      return { file, address: key.address };
    };
    const inspect = await make('reviewer');
    const adjudicate = await make('arbitrator');
    reviewer = inspect.file;
    arbitrator = adjudicate.file;
    service = await start({ mode: 'create', dir: join(scratch, 'space'), escrowDir, port: 0,
      reviewer: inspect.address, arbitrator: adjudicate.address, rules: "trade-3.5" });
    origin = service.origin;
  }
  for (engine of ['chrome', 'webkit']) {
    const browser = engine === 'chrome' ? await chromium.launch({ channel: 'chrome' }) : await webkit.launch();
    try {
      await journey(browser);
      await refund(browser);
      console.log(`${engine} ${browser.version()} passed · current versions, one decision, CLI copy, joint refund${service ? ', pending recovery' : ''}`);
    } finally {
      await browser.close();
    }
  }
  if (values.out) console.log('Screenshots saved in the requested directory.');
} catch (error) {
  const lines = [...(error.stack || '').matchAll(/decision-browser\.mjs:(\d+):/g)].map(m => m[1]);
  console.error(`Failed in ${engine || 'setup'} at ${stage} (lines ${lines.join(', ') || 'unknown'}).`);
  process.exitCode = 1;
} finally {
  await service?.close();
  await rm(scratch, { recursive: true, force: true });
}
