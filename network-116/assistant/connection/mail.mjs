// Validate a mailbox request and its bound receipt without opening a letter.
import { checkMail, checkPacket, hashMail, verifyControl, verifyReceipt } from '../../core/mail.mjs';
import { Failure, check, exact } from './wire.mjs';

export const mailPath = '/v5/mail';
const retention = 2_592_000_000;

function current(at, now) {
  return at >= now - 120_000 && at <= now + 30_000;
}

export function prepareMail(input, key) {
  let args;
  try {
    // checkMail verifies signed controls and returns a private, plain snapshot.
    args = checkMail(input);
  } catch (error) {
    throw new Failure(error?.code === 'INVALID_RECORD' ? 'INVALID_RECORD' : 'INVALID_INPUT');
  }
  const control = args.body;
  const now = Date.now();
  if (control) {
    check(control.key === key, 'INVALID_RECORD');
    check(current(control.at, now), 'INVALID_RECORD');
    if (control.action === 'reserve') check(control.until > Math.max(now, control.at), 'INVALID_RECORD');
  }
  // For an older packet, ask for status by digest instead of disclosing it again.
  if (args.action === 'put') check(current(args.packet.at, now), 'INVALID_RECORD');
  const action = control?.action ?? args.action;
  // An eight-item pull may carry ~350 KiB of base64url. MCP repeats the result.
  const maxBytes = action === 'pull' ? 1024 * 1024 : 16 * 1024;
  return { args, action, maxBytes };
}

function batch(result, box, now) {
  check(exact(result, ['state', 'packets']) && result.state === 'items'
    && Array.isArray(result.packets) && result.packets.length <= 8);
  const mids = new Set();
  for (const item of result.packets) {
    const packet = checkPacket(item);
    check(packet.box === box && !mids.has(packet.mid)
      && packet.at + retention > now && packet.at <= now + 30_000);
    mids.add(packet.mid);
  }
}

function delivery(result, request, key, now) {
  const item = request.packet ?? request;
  const expected = request.action === 'put' ? hashMail(item) : item.digest;
  check(exact(result, ['state', 'box', 'mid', 'digest', 'until', 'proof'])
    && result.box === item.box && result.mid === item.mid && result.digest === expected);
  const { state, until, proof } = result;
  if (state === 'missing') {
    check(until === null && proof === null);
    return;
  }
  check(Number.isSafeInteger(until) && until > now && until <= now + retention + 30_000);
  if (request.action === 'put') check(until === item.at + retention);
  if (state === 'taken') {
    // A later status may carry an old ack. At first storage, sender and
    // recipient timestamps can differ by the combined 120s + 30s clock window.
    const ack = verifyControl(proof);
    check(ack.action === 'ack' && ack.key === key && ack.box === item.box
      && ack.mid === item.mid && ack.digest === expected
      && ack.at >= until - retention - 150_000 && ack.at <= now + 30_000);
    return;
  }
  const canStore = request.action === 'put' || request.action === 'status';
  check(proof === null && (state === 'discarded' || (state === 'stored' && canStore)));
}

export function checkedReceipt(signed, input, key) {
  const body = verifyReceipt(signed, key);
  const now = Date.now();
  check(body.key === key && body.request === hashMail(input) && current(body.at, now));
  if (input.body) check(current(input.body.at, body.at));
  const request = input.body ?? input;
  const { result } = body;
  if (request.action === 'reserve') {
    check(exact(result, ['state', 'box', 'x', 'until']) && result.state === 'reserved'
      && result.box === request.box && result.x === request.x
      && result.until === request.until && result.until > now);
  } else if (request.action === 'pull') {
    batch(result, request.box, now);
  } else {
    delivery(result, request, key, now);
  }
  return signed;
}
