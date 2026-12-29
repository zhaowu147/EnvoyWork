// Browser and Node 24. Keep the portable private key in the trusted host.
// This module has no imports, persistence, network access or implicit identity.
const encoder = new TextEncoder();
const domain = 'envoywork.trade.3.1.action\n';
const algorithm = 'Ed25519';
const addressPrefix = 'trade1_';
const maxFileBytes = 1024 * 1024;

export const answerWindowMs = 259200000;
export const tariff = Object.freeze({
  standardBps: 200, flat: 500, platform: 200, cardBps: 100, fastBps: 50, legacyAdvance: 100,
});

function error(code = 'INVALID') {
  return Object.assign(new Error(code), { code });
}

function requireThat(condition) {
  if (!condition) throw error();
}

function hex(bytes) {
  let result = '';
  for (const value of bytes) result += value.toString(16).padStart(2, '0');
  return result;
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// Only fixed-size keys use this conversion. Check the unused bits as well.
function decodeKey(text, size) {
  requireThat(typeof text === 'string' && text.length === Math.ceil(size * 4 / 3)
    && /^[A-Za-z0-9_-]+$/.test(text));
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  requireThat(bytes.length === size && base64url(bytes) === text);
  return bytes;
}

export function isAddress(value) {
  return typeof value === 'string' && /^trade1_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

function id(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

function nonnegative(value) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function text(value, limit) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
    && !/[\uD800-\uDFFF]/u.test(value) && encoder.encode(value).length <= limit;
}

function basename(value) {
  return text(value, 180) && !/[\p{Cc}<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/u.test(value)
    && !/[. ]$/.test(value) && value.trim() !== ''
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

function content(value) {
  if (typeof value !== 'string' || !value.length || value.length % 4 !== 0
      || value.length > 4 * Math.ceil(maxFileBytes / 3)) return false;
  // Avoid decoding or duplicating the file solely to check its wire spelling.
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  if (value.length / 4 * 3 - padding > maxFileBytes) return false;
  if (/[^A-Za-z0-9+/]/.test(value.slice(0, value.length - padding))) return false;
  if (padding === 2) return /[AQgw]==$/.test(value);
  if (padding === 1) return /[AEIMQUYcgkosw048]=$/.test(value);
  return true;
}

function plain(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Read each own data property once. Refuse accessors and non-JSON fields.
function field(object, name) {
  const property = Object.getOwnPropertyDescriptor(object, name);
  requireThat(property?.enumerable && Object.hasOwn(property, 'value'));
  return property.value;
}

function copy(object, schema) {
  requireThat(plain(object) && Reflect.ownKeys(object).length === Object.keys(schema).length);
  const result = {};
  for (const [name, valid] of Object.entries(schema)) {
    const value = field(object, name);
    requireThat(valid(value));
    result[name] = value;
  }
  return result;
}

const currency = value => ['USD', 'EUR', 'CNY'].includes(value);
const bps = value => nonnegative(value) && value <= 10_000;
const priceFields = {
  amount: value => positive(value) && value <= 1_000_000_000,
  currency,
  plan: value => value === 'standard' || value === 'flat',
  escrowBps: bps, platformBps: bps,
  payment: value => value === 'bank' || value === 'card',
  payout: value => value === 'bank' || value === 'fast',
};

// Even the largest intermediate product plus rounding offset is below 2^53.
function portion(amount, rate) {
  return Math.floor((amount * rate + 5_000) / 10_000);
}

function priceOf(input) {
  requireThat(plain(input));
  const price = {};
  for (const [key, valid] of Object.entries(priceFields)) {
    const value = field(input, key);
    requireThat(valid(value));
    price[key] = value;
  }
  return price;
}

function charges({ amount, plan, escrowBps, platformBps, payment, payout }) {
  const escrowFee = plan === 'standard' ? portion(amount, tariff.standardBps) : tariff.flat;
  const platformFee = tariff.platform;
  const paymentFee = payment === 'card' ? portion(amount, tariff.cardBps) : 0;
  const payoutFee = payout === 'fast' ? portion(amount, tariff.fastBps) : 0;
  const buyerEscrow = portion(escrowFee, escrowBps);
  const buyerPlatform = portion(platformFee, platformBps);
  const buyerTotal = amount + buyerEscrow + buyerPlatform + paymentFee;
  const sellerNet = amount - (escrowFee - buyerEscrow) - (platformFee - buyerPlatform) - payoutFee;
  requireThat(sellerNet > 0);
  return { escrowFee, platformFee, paymentFee, payoutFee, buyerEscrow, buyerPlatform, buyerTotal, sellerNet };
}

export function quote(input) {
  return charges(priceOf(input));
}

const advance = value => nonnegative(value) && (value === 0 || value === tariff.legacyAdvance);

export function allocation35(input, sellerBps) {
  return allocation(input, sellerBps, 0, 0, false);
}

export function allocation(input, sellerBps, buyerDeposit, sellerDeposit, formal) {
  requireThat(bps(sellerBps) && advance(buyerDeposit) && advance(sellerDeposit));
  requireThat(typeof formal === 'boolean' && (!formal ||
    (buyerDeposit === tariff.legacyAdvance && sellerDeposit === tariff.legacyAdvance)));
  const price = priceOf(input);
  const q = charges(price);
  const sellerPrincipal = portion(price.amount, sellerBps);
  const buyerPrincipal = price.amount - sellerPrincipal;
  const keptEscrow = portion(q.escrowFee, sellerBps);
  const keptPlatform = portion(q.platformFee, sellerBps);
  const keptPayment = portion(q.paymentFee, sellerBps);
  const keptPayout = portion(q.payoutFee, sellerBps);
  const sellerPayout = portion(q.sellerNet, sellerBps);
  const buyerRefund = q.buyerTotal - sellerPayout - keptEscrow - keptPlatform - keptPayment - keptPayout;
  const buyerCost = formal ? portion(tariff.legacyAdvance, sellerBps) : 0;
  const sellerCost = formal ? tariff.legacyAdvance - buyerCost : 0;
  const buyerReturn = buyerRefund + buyerDeposit - buyerCost;
  const sellerReturn = sellerPayout + sellerDeposit - sellerCost;
  return {
    buyerPrincipal, sellerPrincipal, keptEscrow, keptPlatform, keptPayment, keptPayout,
    buyerRefund, sellerPayout, buyerCost, sellerCost, buyerReturn, sellerReturn,
  };
}

const agreement = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const optionalText = value => value === '' || text(value, 8192);
const transfer = { amount: positive, currency, payee: isAddress };

function fileReferences(files, multipleVersions = false) {
  const length = files.length;
  requireThat(length <= (multipleVersions ? 24 : 12) && Reflect.ownKeys(files).length === length + 1);
  const seen = new Set();
  const result = [];
  for (let i = 0; i < length; i++) {
    const ref = copy(field(files, i), { file: id, version: positive, digest: agreement });
    const key = multipleVersions ? ref.file + '/' + ref.version : ref.file;
    requireThat(!seen.has(key));
    seen.add(key);
    result.push(ref);
  }
  return result;
}

function sequences(refs) {
  const length = refs.length;
  requireThat(length <= 12 && Reflect.ownKeys(refs).length === length + 1);
  const result = [];
  for (let i = 0; i < length; i++) {
    const seq = field(refs, i);
    requireThat(positive(seq) && !result.includes(seq));
    result.push(seq);
  }
  return result;
}

// Field order is the protocol's canonical order, independent of the caller.
const rules = value => ['trade-3.1', 'trade-3.2', 'trade-3.3', 'trade-3.5'].includes(value);
const space = id;
const reason = value => text(value, 2048) && value.trim().length > 0;
const evidence = Array.isArray;
const dispute = { space, agreement, case: positive };
const actions = {
  create: { title: v => text(v, 160), role: v => v === 'buyer' || v === 'seller', rules },
  preview: { space },
  request: { space, creator: isAddress, rules },
  admit: { space, candidate: isAddress },
  close: { space },
  say: { space, text: v => text(v, 8192) },
  put: { space, file: id, base: nonnegative, name: basename, content },
  grant: { space, agent: isAddress, until: positive },
  revoke: { space, agent: isAddress },
  receipt: { space, target: id },
  list: { after: v => v === '' || id(v) },
  history: { space, after: nonnegative },
  recent: { space, before: nonnegative },
  refer: { space, seqs: Array.isArray, files: Array.isArray },
  get: { space, file: id, version: positive },
  audit: { space, after: nonnegative },
  deal: { space },
  offer: { space, base: nonnegative, terms: optionalText, files: Array.isArray, ...priceFields },
  approve: { space, agreement },
  fund: { space, agreement, ...transfer },
  deliver: { space, agreement, base: nonnegative, note: optionalText, files: Array.isArray },
  accept: { space, agreement, delivery: positive },
  release: { space, agreement, delivery: positive, ...transfer },
  pause: { space, agreement },
  resume: { space, agreement },
  cancel: { space, agreement },
  withdraw: { space, agreement, request: positive },
  refund: { space, agreement, request: positive, ...transfer },
  reconcile: { space, target: id },
  challenge: { space, agreement, base: nonnegative, delivery: nonnegative, reason, evidence },
  retract: dispute,
  answer: { ...dispute, reason, evidence },
  mediate: { ...dispute, sellerBps: bps, reason, evidence },
  respond: { ...dispute, proposal: positive, agree: value => typeof value === 'boolean', reason },
  deposit: { ...dispute, proposal: positive, payer: isAddress, amount: value => value === tariff.legacyAdvance, currency },
  rule: { ...dispute, proposal: positive, sellerBps: bps, reason, evidence },
  decide: { ...dispute, answer: nonnegative, sellerBps: bps, reason, evidence },
  execute: {
    ...dispute, decision: positive, sellerBps: bps, currency, buyer: isAddress, seller: isAddress,
    buyerReturn: nonnegative, sellerReturn: nonnegative,
  },
};

function actionCopy(action) {
  requireThat(plain(action));
  const op = field(action, 'op');
  requireThat(typeof op === 'string' && Object.hasOwn(actions, op));
  // Without space the store may return only the actor's own create receipt.
  let shape = actions[op];
  if (op === 'receipt' && !Object.hasOwn(action, 'space')) shape = { target: id };
  if (op === 'execute' && Object.hasOwn(action, 'decline')) shape = { ...shape, decline: positive };
  const result = copy(action, { op: value => value === op, ...shape });
  if (op === 'offer' || op === 'deliver') {
    result.files = fileReferences(result.files);
    requireThat(result.files.length || (op === 'offer' ? result.terms : result.note).trim());
    if (op === 'offer') quote(result);
  }
  if (op === 'refer') {
    result.seqs = sequences(result.seqs);
    result.files = fileReferences(result.files, true);
    requireThat(result.seqs.length || result.files.length);
  }
  if (Object.hasOwn(result, 'evidence')) {
    result.evidence = sequences(result.evidence);
    if (['mediate', 'rule', 'decide'].includes(op)) requireThat(result.evidence.length > 0);
  }
  return result;
}

export function agreementBytes(input) {
  requireThat(plain(input));
  const referred = Object.hasOwn(input, 'arbitrator');
  const singleDecision = Object.hasOwn(input, 'rules');
  requireThat(!singleDecision || referred);
  const body = copy(input, {
    provider: id, ledger: id, buyer: isAddress, seller: isAddress,
    ...(referred ? { arbitrator: isAddress } : {}),
    ...(singleDecision ? { rules: value => value === 'trade-3.5' } : {}),
    seq: positive, action: plain,
  });
  requireThat(body.buyer !== body.seller && field(body.action, 'op') === 'offer');
  if (referred) requireThat(body.arbitrator !== body.buyer && body.arbitrator !== body.seller);
  body.action = actionCopy(body.action);
  body.quote = quote(body.action);
  if (singleDecision) {
    const { seq, action, quote, ...binding } = body;
    const terms = { ...binding, answerWindowMs, seq, action, quote };
    return encoder.encode('envoywork.trade.3.5.agreement\n' + JSON.stringify(terms));
  }
  const prefix = referred ? 'envoywork.trade.3.3.agreement\n' : 'envoywork.trade.3.2.agreement\n';
  return encoder.encode(prefix + JSON.stringify(body));
}

// Shared by the local signer and the independent Node verification boundary.
export function signingInput(input, signed) {
  const shape = {
    v: value => value === 1, provider: id, actor: isAddress, as: isAddress,
    rid: id, at: positive, action: plain,
  };
  if (signed) shape.signature = value => typeof value === 'string' && /^[A-Za-z0-9_-]{85}[AQgw]$/.test(value);
  const { signature, ...body } = copy(input, shape);
  body.action = actionCopy(body.action);
  const bytes = encoder.encode(domain + JSON.stringify(body));
  return { body, bytes, signature };
}

export function newId() {
  try {
    return hex(crypto.getRandomValues(new Uint8Array(16)));
  } catch {
    throw error('UNAVAILABLE');
  }
}

export async function digest(bytes) {
  requireThat(bytes instanceof Uint8Array);
  try {
    return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  } catch {
    throw error('UNAVAILABLE');
  }
}

export async function generateIdentity() {
  try {
    const keys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
    const publicBytes = await crypto.subtle.exportKey('raw', keys.publicKey);
    const privateBytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
    try {
      return {
        address: addressPrefix + base64url(new Uint8Array(publicBytes)),
        privateKey: base64url(privateBytes),
      };
    } finally {
      privateBytes.fill(0);
    }
  } catch {
    throw error('UNAVAILABLE');
  }
}

// Reject an accidental paste or upload of the active signing key locally.
// The server has no such key and cannot perform this check.
function guardKey(action, privateKey, secret) {
  if (action.text?.includes(privateKey) || action.title?.includes(privateKey)
      || action.terms?.includes(privateKey) || action.note?.includes(privateKey)
      || action.reason?.includes(privateKey) || action.name?.includes(privateKey)) throw error('DENIED');
  if (action.op === 'put') {
    const file = atob(action.content);
    if (file.includes(privateKey) || file.includes(String.fromCharCode(...secret))) throw error('DENIED');
  }
}

export async function sign(identity, provider, action, options = {}) {
  const { address, privateKey } = copy(identity, { address: isAddress, privateKey: v => typeof v === 'string' });
  requireThat(plain(options));
  const settings = {};
  for (const name of Reflect.ownKeys(options)) {
    requireThat(name === 'as' || name === 'rid' || name === 'at');
    settings[name] = field(options, name);
  }
  const { body, bytes } = signingInput({
    v: 1, provider, actor: address, as: Object.hasOwn(settings, 'as') ? settings.as : address,
    rid: Object.hasOwn(settings, 'rid') ? settings.rid : newId(),
    at: Object.hasOwn(settings, 'at') ? settings.at : Date.now(), action,
  }, false);

  // RFC 8410 PKCS#8 with one 32-byte Ed25519 seed and no optional attributes.
  if (!globalThis.crypto?.subtle) throw error('UNAVAILABLE');
  const secret = decodeKey(privateKey, 48);
  try {
    requireThat(hex(secret.subarray(0, 16)) === '302e020100300506032b657004220420');
    guardKey(body.action, privateKey, secret);
    const key = await crypto.subtle.importKey('pkcs8', secret, algorithm, false, ['sign']);
    const raw = decodeKey(address.slice(addressPrefix.length), 32);
    const publicKey = await crypto.subtle.importKey('raw', raw, algorithm, false, ['verify']);
    const signature = await crypto.subtle.sign(algorithm, key, bytes);
    requireThat(await crypto.subtle.verify(algorithm, publicKey, signature, bytes));
    return { ...body, signature: base64url(new Uint8Array(signature)) };
  } catch (cause) {
    if (cause?.code === 'DENIED') throw error('DENIED');
    throw error(cause?.name === 'NotSupportedError' ? 'UNAVAILABLE' : 'INVALID');
  } finally {
    secret.fill(0);
  }
}
