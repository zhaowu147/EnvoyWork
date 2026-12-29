import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { digest, newId, quote, sign, signingInput } from '../protocol/client.mjs';
import { isAddress } from '../protocol/verify.mjs';
import {
  actionInput, check, fileLimit, guardAttachment, identityAt, keygen, readFile, verifiedBytes, writeFresh,
} from './files.mjs';
import { connect } from './transport.mjs';
import { afterCommand, beforeCommand, checkedDeal, currentView, dealWrites, recentPage, verifyDealHistory } from './deal.mjs';
import { disputeWrites, humanAction, guidance } from './dispute.mjs';
import {
  citations, compare, guide, single, validSummary, verifyActivity, verifyRecent, verifyReferences,
} from './decision.mjs';
import { saveReceipts, showReceipts, split } from './receipts.mjs';

const signed = 'origin provider key transport? as? rid?';
const commands = {
  help: '',
  keygen: 'key',
  address: 'key',
  id: '',
  quote: 'input?',
  compare: 'input?',
  current: signed + ' space',
  allocation: 'input?',
  'save-receipts': signed + ' space output',
  'show-receipts': 'input digest?',
  describe: 'origin provider? transport?',
  action: signed + ' input?',
  upload: signed + ' space input name? file? base?',
  download: signed + ' space file version output digest?',
  receipt: signed + ' target space?',
};
const writes = new Set(['create', 'request', 'admit', 'say', 'put', 'grant', 'revoke', 'close', ...dealWrites]);
const isId = v => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
const isDigest = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const positive = v => Number.isSafeInteger(v) && v > 0;

function options(command, args) {
  check(Object.hasOwn(commands, command));
  const fields = commands[command].split(' ').filter(Boolean);
  const schema = {};
  for (const field of fields) schema[field.replace('?', '')] = { type: 'string', multiple: true };
  const { values } = parseArgs({ args, options: schema, strict: true, allowPositionals: false });
  for (const field of fields) {
    const key = field.replace('?', '');
    if (values[key] === undefined && field.endsWith('?')) continue;
    check(values[key]?.length === 1 && values[key][0] !== '');
    values[key] = values[key][0];
  }
  if (values.provider) check(isId(values.provider));
  if (values.rid) check(isId(values.rid));
  return values;
}

function integer(value) {
  check(/^(?:0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}

async function makeAction(command, opts, stdin) {
  const { input, space, file } = opts;
  if (command === 'action') return actionInput(input, stdin);
  if (command === 'save-receipts' || command === 'current') return { op: 'deal', space };
  if (command === 'receipt') {
    return { op: 'receipt', target: opts.target, ...(space && { space }) };
  }
  if (command === 'download') {
    if (opts.digest) check(isDigest(opts.digest));
    return { op: 'get', space, file, version: integer(opts.version) };
  }
  check(Boolean(file) === Boolean(opts.base));
  const bytes = readFile(input, fileLimit);
  return {
    op: 'put', space, file: file ?? newId(), base: file ? integer(opts.base) : 0,
    name: opts.name ?? basename(input), content: bytes.toString('base64'),
  };
}

function validReceipt(action, result, checksum) {
  if (!isId(result.space) || !positive(result.seq)) return false;
  const create = action.op === 'create'
    || action.op === 'receipt' && (!action.space || Object.hasOwn(result, 'expires'));
  if (create) {
    return Object.keys(result).length === 3 && result.seq === 1 && positive(result.expires);
  }
  if (action.op === 'put' || action.op === 'receipt' && Object.hasOwn(result, 'file')) {
    return Object.keys(result).length === 5 && isId(result.file) && positive(result.version)
      && isDigest(result.digest) && (action.op === 'receipt'
        || result.file === action.file && result.version === action.base + 1 && result.digest === checksum);
  }
  return Object.keys(result).length === 2;
}

function verifyResult(action, result, checksum, site) {
  const { op, space } = action;
  const valid = condition => check(condition, 'UNAVAILABLE');
  if (['preview', 'history', 'receipt'].includes(op) || writes.has(op)) {
    if (space) valid(result.space === space);
  }
  if (writes.has(op) || op === 'receipt') valid(validReceipt(action, result, checksum));
  if (op === 'preview') {
    valid(Object.keys(result).length === 5 && isAddress(result.creator) && ['buyer', 'seller'].includes(result.role)
      && positive(result.expires) && result.rules === site.rules);
  }
  if (['history', 'list', 'audit'].includes(op)) {
    const rows = result[{ history: 'events', list: 'spaces', audit: 'entries' }[op]];
    if (op === 'history') valid(validSummary(result) && Object.keys(result).length === 9);
    else valid(Object.keys(result).length === 2);
    valid(Array.isArray(rows) && rows.length <= 40);
    let position = action.after;
    for (const row of rows) {
      const next = op === 'list' ? row?.space : row?.seq;
      valid((op === 'list' ? isId(next) : positive(next)) && next > position);
      if (op === 'list') {
        valid(validSummary(row) && Object.keys(row).length === (single(site) ? 8 : 7));
        if (single(site)) verifyActivity(row);
      } else valid(isAddress(row.actor) && positive(row.at));
      if (op === 'history') {
        const simulation = site.simulation;
        const allowed = row.op === 'settled' ? simulation : writes.has(row.op) && (simulation || !dealWrites.has(row.op));
        valid(isAddress(row.as) && allowed && row.data && typeof row.data === 'object');
      }
      if (op === 'audit') valid(row.space === space);
      position = next;
    }
    valid(result.next === null || (rows.length > 0 && result.next === position));
  }
}

function errorCode(error) {
  const code = error?.code;
  if (['INVALID', 'DENIED', 'EXPIRED', 'CONFLICT', 'NOT_FOUND', 'LIMIT'].includes(code)) return code;
  if (code === 'EEXIST') return 'CONFLICT';
  if (['EACCES', 'EPERM', 'ELOOP', 'ERR_ACCESS_DENIED'].includes(code)) return 'DENIED';
  if (code === 'ENOENT') return 'NOT_FOUND';
  if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA' || code?.startsWith('ERR_PARSE_ARGS_')) return 'INVALID';
  return 'UNAVAILABLE';
}

export async function run([command = 'help', ...args], stdin = process.stdin) {
  let rid;
  let uncertain = false;
  try {
    const opts = options(command, args);
    if (command === 'help') {
      return { ok: true, result: {
        usage: 'node cli.mjs COMMAND --option VALUE. Fields ending in ? are optional.',
        commands, transport: 'http (default) or mcp', action: 'One JSON action on stdin or via --input.',
        current: '3.5 only. Check terms, current delivery, cited revisions, deadline and capacity.',
        compare: 'Offline comparison of both plans for one price, payment, payout and fee split.',
        allocation: 'For 3.5 include rules trade-3.5 and sellerBps with the exact price and selected plan.',
      } };
    }
    if (command === 'id') return { ok: true, result: { id: newId() } };
    if (command === 'compare') return { ok: true, result: compare(await actionInput(opts.input, stdin)) };
    if (command === 'quote') return { ok: true, result: quote(await actionInput(opts.input, stdin)) };
    if (command === 'allocation') return { ok: true, result: split(await actionInput(opts.input, stdin)) };
    if (command === 'show-receipts') return { ok: true, result: await showReceipts(opts.input, opts.digest) };
    if (command === 'keygen') return { ok: true, result: await keygen(opts.key) };
    if (command === 'describe') return { ok: true, result: (await connect(opts)).description };

    const identity = identityAt(opts.key);
    if (command === 'address') return { ok: true, result: { address: identity.address } };
    const action = await makeAction(command, opts, stdin);
    rid = opts.rid ?? newId();
    const as = opts.as ?? identity.address;
    if (action?.op === 'receipt') check(action.target !== rid && (action.space || as === identity.address));
    const dealCommand = dealWrites.has(action?.op);
    if (dealCommand) {
      check(as === identity.address, 'DENIED');
      signingInput({ v: 1, provider: opts.provider, actor: as, as, rid, at: Date.now(), action }, false);
    }
    // Validate ordinary inputs before connecting. Consequential commands are
    // signed only after checking the live provider and any required snapshot.
    let packet = dealCommand ? null : await sign(identity, opts.provider, action, { rid, as });
    check(!JSON.stringify(action).includes(identity.privateKey), 'DENIED');
    let checksum;
    if (action.op === 'put') {
      const bytes = Buffer.from(action.content, 'base64');
      guardAttachment(bytes, identity);
      checksum = await digest(bytes);
    }

    const channel = await connect(opts);
    const site = channel.description;
    if (action.rules) check(action.rules === site.rules);
    if (dealCommand || action.op === 'deal') check(site.simulation);
    if (command === 'current' || ['decide', 'recent', 'refer'].includes(action.op)) check(single(site));
    if (disputeWrites.has(action.op)) {
      check(single(site) ? !['deposit', 'rule', 'mediate', 'respond'].includes(action.op) : site.rules === 'trade-3.3');
    }
    if (dealCommand) {
      check(identity.address !== site.reviewer && (identity.address === site.arbitrator) === humanAction(action.op), 'DENIED');
      await beforeCommand(channel, identity, action);
      packet = await sign(identity, opts.provider, action, { rid, as });
    }
    uncertain = writes.has(action.op);
    const reply = await channel.execute(packet);
    if (!reply.ok) check(false, reply.error);
    const { result } = reply;
    verifyResult(action, result, checksum, site);
    if (action.op === 'deal') {
      await checkedDeal(result, site, action.space, as);
      if (command === 'save-receipts') return { ok: true, rid, result: await saveReceipts(result, site.rules, opts.output) };
      if (single(site)) {
        const view = command === 'current' ? await currentView(channel, identity, as, result) : null;
        const recent = view?.recent ?? await recentPage(channel, identity, as, action.space);
        const guidance = guide(result, site, identity.address, as, recent);
        if (view) guidance.citations = citations(view.references, recent);
        return { ok: true, rid, result: view ?? result, guidance };
      }
      if (site.arbitrator) return { ok: true, rid, result, guidance: guidance(result, site, identity.address, as) };
    }
    if (action.op === 'recent') verifyRecent(action, result);
    if (['recent', 'history'].includes(action.op) && site.simulation) await verifyDealHistory(result, site);
    if (action.op === 'refer') {
      verifyReferences(action, result);
      const recent = await recentPage(channel, identity, as, action.space);
      await verifyDealHistory({ ...recent, sparse: true, events: result.events }, site);
      return { ok: true, rid, result, citations: citations(result.events, recent) };
    }
    if (dealCommand) {
      try {
        const deal = await afterCommand(channel, identity, action, result);
        if (single(site)) return { ok: true, rid, result, deal, guidance: guide(deal, site, identity.address, as) };
        return { ok: true, rid, result, deal,
          ...(site.arbitrator && { guidance: guidance(deal, site, identity.address, as) }) };
      } catch (error) {
        return { ok: false, rid, result, recorded: true, error: errorCode(error) };
      }
    }
    if (action.op === 'get') {
      const bytes = await verifiedBytes(result, action, opts.digest);
      if (command === 'download') {
        writeFresh(opts.output, bytes);
        delete result.content;
      }
    }
    return { ok: true, rid, result };
  } catch (error) {
    const code = errorCode(error);
    return { ok: false, error: code, rid, ...(uncertain && code === 'UNAVAILABLE' && { uncertain: true }) };
  }
}
