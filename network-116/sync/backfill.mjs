// Explicit one-shot operator command. Never opens a directory database.
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { pairId, toHead } from '../core/index.mjs';
import { verifyMeshItem } from '../core/mesh.mjs';
import { origin } from '../core/wire.mjs';
import { refreshWitness } from '../transport/witness.mjs';
import { validatePage } from './index.mjs';
import { transport } from './wire.mjs';

const pageSize = 8;
const validStamp = /^[A-Za-z0-9_-]{21}[AQgw]$/;
// Node's permission model can deny descriptor-only fsyncSync (flush:true).
// Request synchronous writes at open time, on the authorized path only.
const exclusive = {
  mode: 0o600,
  flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_SYNC,
};

function requireValid(value) {
  if (!value) throw new Error('UNAVAILABLE');
}

function options() {
  const names = ['a', 'b', 'witness', 'witness-stamp', 'cursor', 'pages'];
  const args = process.argv.slice(2);
  // A canonical base64url stamp can start with "-" or "--". Bind this
  // particular value before parseArgs interprets it as another option.
  const i = args.indexOf('--witness-stamp');
  if (i >= 0 && validStamp.test(args[i + 1])) args.splice(i, 2, '--witness-stamp=' + args[i + 1]);
  const { values, tokens } = parseArgs({
    args,
    options: Object.fromEntries(names.map(name => [name, { type: 'string' }])),
    tokens: true,
  });
  requireValid(tokens.length === Object.keys(values).length);
  const { a, b, witness: node, 'witness-stamp': stamp, cursor, pages = '1' } = values;
  const pair = pairId(a, b);
  requireValid(origin(node) && node !== a && node !== b && validStamp.test(stamp));
  requireValid(cursor && /^[1-8]$/.test(pages));
  // Detect a changed configuration or damaged local cursor. This checksum
  // is not authority to trust a cursor from another operator.
  const binding = (epoch, after) => createHash('sha256')
    .update(JSON.stringify([a, pair, node, stamp, epoch, after])).digest('base64url');
  return { a, pair, pin: { node, stamp }, cursor: resolve(cursor), binding, pages: Number(pages) };
}

// Keep the last fully acknowledged page on disk. Refuse an unrelated file,
// a shared writable folder or a concurrent change to the saved position.
function openCursor(file, binding) {
  const parent = dirname(file);
  const folder = statSync(parent);
  requireValid(folder.isDirectory() && !(folder.mode & 0o022));
  const original = lstatSync(file, { throwIfNoEntry: false });
  let saved;
  if (original) {
    requireValid(original.isFile() && original.nlink === 1 && original.size <= 1024);
    saved = readFileSync(file, 'utf8');
  }
  const state = saved === undefined ? { epoch: null, after: 0 } : JSON.parse(saved);
  if (original) {
    const { epoch, after } = state;
    requireValid(Object.keys(state).length === 3 && typeof epoch === 'string'
      && /^[a-zA-Z0-9_-]{16,128}$/.test(epoch) && Number.isSafeInteger(after) && after >= 0
      && state.binding === binding(epoch, after));
  }

  function save(epoch, after) {
    const data = JSON.stringify({ binding: binding(epoch, after), epoch, after }) + '\n';
    if (data === saved) return;
    if (saved === undefined) {
      // The first write binds only the starting position. O_EXCL refuses
      // races and symlinks without needing permission to create hard links.
      requireValid(after === 0);
      writeFileSync(file, data, exclusive);
    } else {
      const temp = join(parent, '.backfill-' + randomUUID());
      writeFileSync(temp, data, exclusive);
      try {
        const current = lstatSync(file);
        requireValid(current.isFile() && current.nlink === 1 && current.size <= 1024
          && readFileSync(file, 'utf8') === saved);
        renameSync(temp, file);
      } catch (error) {
        unlinkSync(temp);
        throw error;
      }
    }
    saved = data;
    Object.assign(state, { epoch, after });
  }
  return { state, save };
}

function expired(head) {
  return head.expiresAt !== null && head.expiresAt <= Date.now();
}

async function backfill(report) {
  report.reason = 'options';
  const { a, pair, pin, cursor, binding, pages } = options();
  report.reason = 'cursor';
  const { state, save } = openCursor(cursor, binding);
  const client = transport(a);
  let contacted = false;
  try {
    while (report.pages < pages) {
      report.reason = 'page';
      const page = await client.request('state', state.after, pageSize);
      validatePage(page, 'state', state.after, pair, pageSize);
      report.reason = 'cursor';
      if (state.epoch === null) save(page.epoch, 0);
      requireValid(state.epoch === page.epoch);

      for (const item of page.items) {
        report.reason = 'evidence';
        if (!item.record) {
          const evidence = verifyMeshItem(item, 'state');
          if (evidence.conflict) report.conflicts++;
          else report.expired++;
          continue;
        }
        const expected = toHead(item.record);
        if (contacted) await sleep(200);
        if (expired(expected)) {
          report.expired++;
          continue;
        }
        report.reason = 'refresh';
        contacted = true;
        const { owner, id } = expected;
        const actual = await refreshWitness(pin, { pair, owner, id });
        requireValid(isDeepStrictEqual(actual, expected) && !expired(expected));
        report.verified++;
      }
      report.reason = 'cursor';
      save(page.epoch, page.next);
      report.pages++;
      if (!page.more) return 'atTip';
    }
    return 'more';
  } finally {
    client.close();
  }
}

const report = { status: 'paused', pages: 0, verified: 0, expired: 0, conflicts: 0 };
try {
  report.status = await backfill(report);
  delete report.reason;
} catch {
  process.exitCode = 1;
}
process.stdout.write(JSON.stringify(report) + '\n');
