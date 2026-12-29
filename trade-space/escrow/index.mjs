// The trade process sends one bounded request at a time. Only the child opens SQLite.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
import { isAddress, quote, tariff } from '../protocol/client.mjs';
import { parseJSON } from '../protocol/verify.mjs';

const entry = fileURLToPath(new URL('./ledger.mjs', import.meta.url));
const modules = ['./index.mjs', '../protocol/client.mjs', '../protocol/verify.mjs']
  .map(file => '--allow-fs-read=' + fileURLToPath(new URL(file, import.meta.url)));
const codes = new Set(['INVALID', 'CONFLICT', 'DENIED', 'LIMIT', 'UNAVAILABLE']);
const fields = [
  'provider', 'ledger', 'space', 'agreement', 'reference', 'op', 'buyer', 'seller',
  'amount', 'currency', 'plan', 'escrowBps', 'platformBps', 'payment', 'payout', 'delivery',
];
const decisionFields = ['case', 'decision', 'sellerBps'];
const legacyFields = {
  deposit: ['case', 'proposal', 'payer', 'fee'],
  execute: ['case', 'proposal', 'decision', 'sellerBps', 'buyerDeposit', 'sellerDeposit'],
  refund: ['case', 'proposal', 'buyerDeposit', 'sellerDeposit'],
};

function check(condition, code = 'INVALID') {
  if (!condition) throw Object.assign(new Error(code), { code });
}

function id(value) {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

function number(value) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function legacyDispute(value) {
  const { legacyAdvance } = tariff;
  check(number(value.case) && value.case > 0 && number(value.proposal) && value.proposal > value.case);
  if (value.op === 'refund') check(value.delivery === null);
  else check(number(value.delivery) && value.delivery < value.case);
  if (value.op === 'deposit') {
    check(value.fee === legacyAdvance && (value.payer === value.buyer || value.payer === value.seller));
    return;
  }
  const { buyerDeposit, sellerDeposit, sellerBps, decision } = value;
  for (const paid of [buyerDeposit, sellerDeposit]) check(number(paid) && (paid === 0 || paid === legacyAdvance));
  if (value.op === 'refund') {
    check(buyerDeposit + sellerDeposit > 0);
  } else {
    check(number(sellerBps) && sellerBps <= 10000 && number(decision) && decision >= value.proposal);
    const required = decision === value.proposal ? 0 : legacyAdvance;
    check(buyerDeposit === required && sellerDeposit === required);
  }
}

function readFields(input, value, names) {
  for (const key of names) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    check(field?.enumerable && Object.hasOwn(field, 'value'));
    value[key] = field.value;
  }
}

// Both sides of the pipe validate and copy the same exact list of scalar fields.
export function instruction(input, arbitrator, rules) {
  check(rules === undefined || (rules === 'trade-3.5' && isAddress(arbitrator)));
  check(input && typeof input === 'object' && !types.isProxy(input)
    && [Object.prototype, null].includes(Object.getPrototypeOf(input)));
  const value = {};
  readFields(input, value, fields);
  check(id(value.provider) && id(value.ledger) && id(value.space) && id(value.reference));
  check(typeof value.agreement === 'string' && /^[0-9a-f]{64}$/.test(value.agreement));
  check(isAddress(value.buyer) && isAddress(value.seller) && value.buyer !== value.seller);
  if (arbitrator) check(value.buyer !== arbitrator && value.seller !== arbitrator, 'DENIED');
  const count = Reflect.ownKeys(input).length;
  if (rules === 'trade-3.5' && value.op === 'execute') {
    check(count === fields.length + decisionFields.length);
    readFields(input, value, decisionFields);
    check(number(value.delivery) && number(value.case) && value.delivery < value.case);
    check(number(value.decision) && value.decision > value.case);
    check(number(value.sellerBps) && value.sellerBps <= 10000);
  } else if (value.op === 'deposit' || value.op === 'execute' || (value.op === 'refund' && count > fields.length)) {
    check(rules === undefined && arbitrator && count === fields.length + legacyFields[value.op].length);
    readFields(input, value, legacyFields[value.op]);
    legacyDispute(value);
  } else {
    check(count === fields.length && ['fund', 'release', 'refund'].includes(value.op));
    check(value.op === 'release' ? Number.isSafeInteger(value.delivery) && value.delivery > 0
      : value.delivery === null);
  }
  quote(value);
  return value;
}

function call(dir, request) {
  const input = JSON.stringify(request);
  check(Buffer.byteLength(input) <= 8192);
  let reply;
  try {
    // Node expands a directory permission only if it already exists at startup.
    const access = [dir, dir + '/*'].flatMap(path => ['--allow-fs-read=' + path, '--allow-fs-write=' + path]);
    const child = spawnSync(process.execPath, [
      '--no-warnings', '--max-old-space-size=32', '--permission', ...modules, ...access, entry,
    ], {
      input, encoding: 'utf8', env: {}, stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: 4096, timeout: 2000, killSignal: 'SIGKILL',
    });
    check(!child.error && child.status === 0);
    reply = parseJSON(child.stdout);
    check(reply && typeof reply === 'object' && Object.keys(reply).length === 1);
  } catch {
    check(false, 'UNAVAILABLE');
  }
  if (codes.has(reply.error)) check(false, reply.error);
  check(Object.hasOwn(reply, 'result'), 'UNAVAILABLE');
  return reply.result;
}

export function openEscrow(options) {
  check(options && typeof options === 'object');
  const { dir: path, mode, provider, arbitrator, rules } = options;
  check(arbitrator === undefined || isAddress(arbitrator));
  check(rules === undefined || (rules === 'trade-3.5' && isAddress(arbitrator)));
  check(mode === 'create' || mode === 'existing');
  check(id(provider) && typeof path === 'string' && path.length && !/[\0*]/.test(path));
  const dir = resolve(path);
  check(dir !== '/' && !dir.includes('*') && Buffer.byteLength(dir) <= 4096);
  const context = { dir, provider, arbitrator, rules };
  const binding = call(dir, { ...context, mode });
  check(id(binding?.id) && binding.id !== provider && typeof binding.files === 'string', 'UNAVAILABLE');
  let closed = false;

  function invoke(data) {
    check(!closed, 'UNAVAILABLE');
    const result = call(dir, { ...context, mode: 'existing', binding, ...data });
    if (result === null && data.lookup) return null;
    const reference = data.lookup ?? data.settle.reference;
    check(result?.reference === reference && result.provider === provider
      && result.ledger === binding.id && Number.isSafeInteger(result.at) && result.at > 0, 'UNAVAILABLE');
    return result;
  }

  return Object.freeze({
    id: binding.id,
    settle(input) {
      const value = instruction(input, arbitrator, rules);
      check(value.provider === provider && value.ledger === binding.id, 'DENIED');
      return invoke({ settle: value });
    },
    lookup(reference) {
      check(id(reference));
      return invoke({ lookup: reference });
    },
    close() { closed = true; },
  });
}
