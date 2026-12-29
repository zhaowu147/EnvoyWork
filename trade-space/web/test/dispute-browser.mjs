// Run only against a disposable loopback service. No test routes or injected application state.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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
const scratch = await mkdtemp(join(tmpdir(), 'trade-dispute-'));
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

async function fund(buyer, seller) {
  await click(buyer, 'New proposal');
  await dialog(buyer).getByLabel('Terms').fill('Translate both paragraphs, including the café description.');
  await dialog(buyer).getByLabel('Price', { exact: true }).fill('100');
  await click(buyer, 'Review proposal');
  await confirm(buyer, 'Share proposal');
  for (const page of [seller, buyer]) {
    await click(page, 'Refresh');
    await click(page, 'Approve terms');
    await evidence(dialog(page), 'Human review');
    assert.match(await dialog(page).innerText(), /combined cost is USD 1\.00/);
    await confirm(page, 'Approve terms');
  }
  await decide(buyer, 'Fund escrow');
  await evidence(buyer, 'Escrow funded');
  await click(seller, 'Refresh');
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

async function inspectFiles(page) {
  await click(page, 'Files');
  await absent(page, '[data-do=upload]');
  for (const [version, buffer] of [[1, first], [2, second]]) {
    const download = page.waitForEvent('download');
    await click(page, 'Download version ' + version);
    const result = await download;
    assert.ok((await readFile(await result.path())).equals(buffer));
    await result.delete();
  }
  await click(page, 'Case');
}

async function account(page, name, reason, proof, share) {
  stage = name;
  await click(page, name);
  const form = dialog(page);
  await form.getByLabel('Reason').fill(reason);
  if (share) {
    await form.getByLabel('Seller share (%)').fill(share);
    await click(page, 'Review details');
    await evidence(form, 'Cite at least one shared event for this decision.');
  }
  if (proof) {
    await click(page, 'Choose evidence');
    await form.getByLabel(proof).check();
  }
  await click(page, 'Review details');
  await evidence(form, reason);
  if (name === 'Open a case' && proof.includes('translation.txt')) {
    await click(page, 'Edit draft');
    assert.ok(await form.getByLabel(proof).isChecked());
    assert.equal(await form.getByLabel('Reason').inputValue(), reason);
    await form.getByLabel(proof).evaluate(el => el.scrollIntoView({ block: 'center' }));
    await shot(page, 'cited-version');
    await click(page, 'Review details');
  }
  await confirm(page, name);
  await absent(page, 'dialog[open]');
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

async function advance(seller, exerciseRecovery) {
  await click(seller, 'Refresh');
  await click(seller, 'Pay advance');
  await checkAmounts(seller, exerciseRecovery ? 'contested-advance' : 'refund-advance', ['USD 1.00']);
  if (service && exerciseRecovery) {
    const parked = join(scratch, 'offline');
    await rename(escrowDir, parked);
    try {
      await confirm(seller, 'Pay advance');
      await evidence(seller, 'Awaiting a receipt');
      await seller.reload();
      await idle(seller);
      await click(seller, 'Case');
      await evidence(seller, 'Awaiting a receipt');
      await absent(seller, '[data-value=deposit]');
      await shot(seller, 'pending-advance');
    } finally {
      await rename(parked, escrowDir);
    }
    await decide(seller, 'Check pending instruction');
  } else await confirm(seller, 'Pay advance');
  await evidence(seller, 'Seller advance · USD 1.00');
  assert.equal(requests(seller, 'deposit').length, 1);
}

async function askRefund(page) {
  await click(page, 'Agreement');
  await click(page, 'Refund options');
  await decide(page, 'Request full refund');
  await click(page, 'Case');
}

// Let the gateway receive a real stale instruction after the buyer withdraws
// the cited request. The request, response and ledger are never substituted.
async function withdrawDuringExecution(buyer, seller, label) {
  stage = 'withdrawal after signing';
  const path = origin + '/v1/action';
  const hold = async route => {
    try {
      if (route.request().postDataJSON().action.op === 'execute') await decide(buyer, 'Withdraw request');
    } finally {
      await route.continue();
    }
  };
  await click(seller, label);
  await seller.route(path, hold);
  try {
    const response = seller.waitForResponse(r => r.url() === path && r.request().postDataJSON().action.op === 'execute');
    await confirm(seller, label);
    assert.equal((await (await response).json()).error, 'CONFLICT');
  } finally {
    await seller.unroute(path, hold);
  }
  await absent(seller, 'dialog[open], [data-do=receipt], [data-value=decline]');
  await evidence(seller, 'Execute decision');
  assert.match(await seller.locator('#notice').innerText(), /Trade status changed.*not carried out/);
  await askRefund(buyer);
  await click(seller, 'Refresh');
}

async function execute(buyer, seller, formal) {
  const executor = formal ? seller : buyer;
  const amounts = formal ? ['USD 41.20', 'USD 59.40'] : ['USD 40.80', 'USD 58.80'];
  const label = formal ? 'Decline refund and execute' : 'Execute decision';
  stage = 'decision review';
  await click(executor, 'Refresh');
  await evidence(executor, formal ? 'Ruling recorded' : 'Split agreed');
  if (formal) {
    await click(executor, 'Execute decision');
    await dialog(executor).getByRole('checkbox').check();
    await click(buyer, 'Refresh');
    await askRefund(buyer);
    await absent(buyer, '[data-value=execute], [data-value=decline]');
    await click(executor, 'Execute decision');
    await absent(executor, 'dialog[open], [data-value=execute]');
    assert.equal(requests(executor, 'execute').length, 0);
    assert.match(await executor.locator('#notice').innerText(), /Trade status changed.*not carried out/);
    await evidence(executor, 'Confirm full refund');
    await shot(executor, 'refund-or-execute');
    await withdrawDuringExecution(buyer, executor, label);
  }
  for (const size of [desktop, mobile, landscape, narrow]) {
    stage = label + ' ' + size.width;
    await executor.setViewportSize(size);
    await click(executor, label);
    await checkAmounts(executor, (formal ? 'formal-' : 'agreed-') + size.width, amounts);
    if (size !== narrow) await click(executor, 'Cancel');
  }
  if (formal) {
    const boxes = dialog(executor).getByRole('checkbox');
    assert.equal(await boxes.count(), 2);
    await boxes.last().check();
    await click(executor, label);
    assert.equal(requests(executor, 'execute').length, 1);
    await boxes.first().check();
    await click(executor, label);
  } else await confirm(executor, label);
  await evidence(executor, 'Decision executed');
  const instruction = requests(executor, 'execute').at(-1);
  assert.equal(requests(executor, 'execute').length, formal ? 2 : 1);
  assert.equal(Object.hasOwn(instruction, 'decline'), formal);
  if (formal) assert.ok(instruction.decline > requests(executor, 'execute')[0].decline);
  await click(executor, 'Decision #' + instruction.decision + ' executed');
  await shot(executor, formal ? 'ruling-receipt' : 'agreed-receipt');
  await click(executor, 'History');
  if (formal) await evidence(executor, 'Declined refund request #' + instruction.decline);
  await click(executor, 'Case');
}

async function runJourney(browser, journey) {
  const formal = journey === 'ruling';
  const mutual = journey === 'agreed';
  const title = `Harbour ${journey} · ${engine}`;
  stage = 'admission and escrow';
  const { buyer, seller } = await invite(browser, mutual ? 'seller' : 'buyer', title);
  const judge = await signIn(browser, arbitrator, 'Referred cases', engine === 'chrome' ? desktop : mobile);
  const review = await signIn(browser, reviewer, 'Operator review', mobile);
  await fund(buyer, seller);
  if (formal) await revisions(seller);
  await click(judge, 'Refresh');
  await absent(judge, 'a[href="/' + new URL(buyer.url()).hash + '"]');
  await click(buyer, 'Refresh');
  for (const p of [seller, buyer]) await click(p, 'Case');
  const opener = mutual ? seller : buyer;
  const answerer = mutual ? buyer : seller;
  const proof = formal ? 'translation.txt · version 2' : '· Terms';
  if (mutual) {
    await account(opener, 'Open a case', 'Please review the brief.', proof);
    await decide(opener, 'Withdraw case');
    await evidence(opener, 'Case withdrawn');
  }
  await account(opener, 'Open a case', formal ? 'The café paragraph is missing in V2.' : 'We need a split.', proof);
  await evidence(opener, 'Waiting for an answer');
  await click(judge, 'Refresh');
  await judge.locator('a[href="/' + new URL(buyer.url()).hash + '"]').click();
  await evidence(judge, 'Waiting for an answer');
  await absent(judge, '[data-do=case], #tab-Audit');
  if (formal) await inspectFiles(judge);
  await click(answerer, 'Refresh');
  await account(answerer, 'Answer case', 'Please take account of the completed portion.', proof);
  await click(judge, 'Refresh');
  await shot(judge, journey + '-human-review');
  await account(judge, 'Propose a split', 'The completed portion has value.', proof, '60');
  if (journey === 'refund') {
    await click(seller, 'Refresh');
    await account(seller, 'Object to split', 'The value is higher.');
    await click(buyer, 'Refresh');
    await evidence(buyer, 'Split contested');
    await absent(buyer, '.returns, [data-value=deposit], [data-value=execute]');
    await shot(buyer, 'first-objection');
    await account(buyer, 'Agree to split', 'I support the original proposal.');
  } else {
    await click(buyer, 'Refresh');
    await account(buyer, 'Agree to split', 'I agree to this split.');
    await absent(buyer, '[data-value=deposit], [data-value=execute]');
    await click(seller, 'Refresh');
    await account(seller, mutual ? 'Agree to split' : 'Object to split', mutual ? 'I agree.' : 'The value is higher.');
  }
  if (mutual) {
    await execute(buyer, seller, false);
    assert.equal(requests(buyer, 'deposit').length + requests(seller, 'deposit').length, 0);
  } else {
    stage = 'advance';
    await advance(seller, formal);
    await click(judge, 'Refresh');
    await absent(judge, '[data-value=rule], [data-value=execute]');
    await click(buyer, 'Refresh');
    if (formal) {
      await decide(buyer, 'Pay advance');
      await click(judge, 'Refresh');
      await account(judge, 'Record ruling', 'I affirm the original split after reviewing both versions.', proof, '60');
      await absent(judge, '[data-do=case], [data-do=deal]');
      await execute(buyer, seller, true);
    } else {
      await askRefund(buyer);
      await click(seller, 'Refresh');
      await click(seller, 'Agreement');
      await click(seller, 'Confirm full refund');
      await checkAmounts(seller, 'advance-return', ['USD 102.00', 'USD 1.00']);
      await confirm(seller, 'Confirm full refund');
      await evidence(seller, 'Buyer refunded');
      await shot(seller, 'full-refund');
    }
  }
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
  await evidence(review, mutual || formal ? 'Decision executed' : 'Buyer refunded');
  await click(review, 'Audit');
  await review.getByText(/Human arbitrator/).first().waitFor();
  if (formal) {
    await evidence(review, 'Retrieved file · version 2');
    await shot(review, 'reviewer-audit');
  }
  for (const page of [buyer, seller, judge, review]) {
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
      reviewer: inspect.address, arbitrator: adjudicate.address });
    origin = service.origin;
  }
  for (engine of ['chrome', 'webkit']) {
    const browser = engine === 'chrome' ? await chromium.launch({ channel: 'chrome' }) : await webkit.launch();
    try {
      for (const journey of ['ruling', 'agreed', 'refund']) await runJourney(browser, journey);
      console.log(`${engine} ${browser.version()} passed · ruling, agreed split, advance refund${service ? ', pending recovery' : ''}`);
    } finally {
      await browser.close();
    }
  }
  if (values.out) console.log('Screenshots saved in the requested directory.');
} catch (error) {
  const lines = [...(error.stack || '').matchAll(/dispute-browser\.mjs:(\d+):/g)].map(m => m[1]);
  console.error(`Failed in ${engine || 'setup'} at ${stage} (lines ${lines.join(', ') || 'unknown'}).`);
  process.exitCode = 1;
} finally {
  await service?.close();
  await rm(scratch, { recursive: true, force: true });
}
