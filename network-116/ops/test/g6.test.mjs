// Isolated packages and child-process permissions. Protocol and recovery
// scenarios belong to interop/feed. No release archive or existing DB is read.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { isolatedRuntime } from '../../test/runtime.mjs';

// The complete G5/G6 assistant tar is separately pinned and exercised by
// ops/check-g6.mjs. Also check the exact changes since the English edition.
const g6Shared = 'ee1ac8ce259012ef6197f480e265017b7a3cc5d71f395ffeda408b452af7e69d';
const meshWaitChanges = {
  'core/mesh.mjs': {
    current: '31bcf33e88a0b6686046fb826ecd8e68a1303463c84e1bee1de8e868bd313605',
    previous: 'acb8d313d283fafb2f0b82674047b3512a47b4b7d9ce8d58d3f92a930b24bfd4',
  },
  'core/mesh.md': {
    current: '0d017fceaa24ea508fac4d6764dd66174d7dd9fde8e3739192a6160b10ca62dd',
    previous: 'ac08b9e87bfec0b1196c95a87b9cf60d5df6ce6fa163965085a61570f04e9490',
  },
};
// The pre-translation edition changed five guides since G6. Product stage
// two also translated witness.md. Verify BOTH earlier complete fingerprints
// after allowing only the exact reviewed English lines at the same paths.
const stageOneShared = '84c42e0bec59d716a49672028d2aa35b7e5269705b874d84f590ae26342e691a';
const revisedGuides = {
  'core/mail.md': {
    current: '54469a14d1f492219b314ae7e5d838e53e43db8d435da2be54ca669f50917364',
    g6: '7daad50a901d7986603cb59043c7caf522fdd953f7e251f0d814e46663284714',
    stageOne: '96d9a3631fe218193ff28012e434bccb70cfba0a3ce6040a45f66b06fefc8f61',
  },
  'core/mesh.md': {
    current: 'ac08b9e87bfec0b1196c95a87b9cf60d5df6ce6fa163965085a61570f04e9490',
    g6: '083de1730c4a77739c97efc7dcbb9288fbf48443fcddadd765bf9527e73f5c08',
    stageOne: 'f0adf743a34049044ad36cb510235a6b00644d5fbd3e3f88ebdd069aa33ca95b',
  },
  'core/pair.md': {
    current: '7d79ab42e6089f37a234811510c6c8e444f4eaabada365e5fc67181485ca40ca',
    g6: '80078983196d3bd1a4bb18c77f351730f45355218de3bb54045d76b5be6dd16d',
    stageOne: 'b4f0f988785196f0f6f4ea814d5b5b5d3bbbe0ab40a5eb247db878711b461d50',
  },
  'core/people.md': {
    current: '3f59cb717c5ba94a1d9b7ed3f1b351581d9abf9c1f407be1205662fe4f91dd71',
    g6: '1380e9cc241d8c891f8f7713f830f295451305bbf5929ddc1364a15cbbaece01',
    stageOne: 'd741f1a3146e9e34cfafdafa333ecd2888369396bdbdbedc9774f731484d6b78',
  },
  'core/signing.md': {
    current: 'ec1c425923bc7395da3a04eabb5d1aa406df232ed9994c2662938f0f777486ba',
    g6: 'f432a78ab9f8c47a4f631d03bd3c9c1e3b09b410e01f2016d87df7927cdf2b41',
    stageOne: 'ece4749c310724196eb478371e6bed2370bf1269dcdebc56bf439edbfd8cb96a',
  },
  'core/witness.md': {
    current: 'd31fb15098f2e6d9b08779a337491936c0cd7d5e6a4d8e600509920976493cc9',
    g6: 'c47fed8ed981157b7b7f3ea1946235cc609d8f054a565488fc4a320b8e29994b',
    stageOne: 'c47fed8ed981157b7b7f3ea1946235cc609d8f054a565488fc4a320b8e29994b',
  },
};

function restoreEdition(lines, revisions, edition) {
  const restored = lines.slice();
  for (const [path, hashes] of Object.entries(revisions)) {
    const index = lines.indexOf(hashes.current + '  ' + path);
    assert.notEqual(index, -1, 'missing or changed shared file: ' + path);
    restored[index] = hashes[edition] + '  ' + path;
  }
  return restored;
}

function checkG6Shared(lines) {
  // Only these four shared files postdate the historical manifest. Require
  // exactly one of each in the verified package before comparing G6 bytes.
  const additions = ['core/display.md', 'core/display.mjs', 'core/portable.md', 'core/portable.mjs'];
  const entries = lines.filter(line => /  (core|transport)\//.test(line));
  const added = entries.filter(line => /^[a-f0-9]{64}  core\/(display|portable)\.(md|mjs)$/.test(line));
  assert.deepEqual(added.map(line => line.split('  ')[1]), additions);
  const shared = entries.filter(line => !added.includes(line));
  const english = restoreEdition(shared, meshWaitChanges, 'previous');
  for (const [edition, expected] of [['stageOne', stageOneShared], ['g6', g6Shared]]) {
    const historical = restoreEdition(english, revisedGuides, edition);
    assert.equal(createHash('sha256').update(historical.join('\n') + '\n').digest('hex'), expected);
  }
}

const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const load = (folder, name) => import(pathToFileURL(join(folder, name)).href);

async function fixture(t) {
  const { root, state, client } = await isolatedRuntime(t, { assistant: true });
  const lines = readFileSync(join(client, 'SHA256SUMS'), 'utf8').split('\n');
  checkG6Shared(lines);
  const server = join(root, 'server');
  const { createOwner, pairId } = await load(client, 'core/index.mjs');
  const { readWitness } = await load(client, 'transport/witness.mjs');
  const a = 'http://127.0.0.1:10101';
  const b = 'http://127.0.0.1:10102';
  const pair = pairId(a, b);
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = String(socket.address().port);
  const node = 'http://127.0.0.1:' + port;
  await new Promise(resolve => socket.close(resolve));
  const database = join(state, 'witness.sqlite');
  const keys = join(root, 'keys');
  mkdirSync(keys, { mode: 0o700 });
  function identity(name) {
    const { owner: key, privateKey } = createOwner();
    const path = join(keys, name);
    writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
    return { path, key };
  }

  // Match the readiness contract in witness/test/server.test.mjs, with
  // isolatedRuntime's empty environment and an optional single-file grant.
  async function witness({ mode, signer, deny = false, timeout = 15000 }, run) {
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + server,
      '--allow-fs-read=' + state, '--allow-fs-write=' + state,
      ...(signer && !deny ? ['--allow-fs-read=' + signer.path] : []),
      'witness/server.mjs', '--db', database, '--mode', mode, '--origin', node,
      '--a', a, '--b', b, '--port', port, ...(signer ? ['--feed-key', signer.path] : []),
    ], { cwd: server, env: {}, stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
    const closed = once(child, 'close');
    let output = 0;
    let error = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', () => { output++; });
    try {
      if (!run) {
        assert.deepEqual(await closed, [1, null]);
        assert.equal(output, 0);
        assert.ok(/^(UNAVAILABLE|INVALID_INPUT)\n$/.test(error), 'unexpected startup diagnostic');
        return;
      }
      const first = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
      assert.ok(first, 'witness did not start');
      const stamp = /^\{"stamp":"([A-Za-z0-9_-]{21}[AQgw])"\}$/.exec(first[0])?.[1];
      assert.ok(stamp, 'unexpected readiness output');
      const pin = { node, stamp };
      const key = { pair, owner: createOwner().owner, id: 'absent' };
      assert.ok(await readWitness(pin, key) === null);
      await run({ ...pin, pair, key: signer?.key });
      child.kill('SIGTERM');
      assert.deepEqual(await closed, [0, null]);
      assert.equal(output, 1);
      assert.equal(error.length, 0);
      return stamp;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  }
  return { root, server, client, database, identity, witness };
}

test('G5/G6 witness client and unconfigured witness retain v7 across a restart', async t => {
  const { witness } = await fixture(t);
  async function disabled({ node, pair, stamp }) {
    const nonce = randomBytes(16).toString('base64url');
    const result = await fetch(node + '/v8/feed', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pair, stamp, nonce, mode: 'delta', after: 0, base: 0 }),
      signal: AbortSignal.timeout(3000), redirect: 'error',
    });
    assert.ok(result.status >= 400 && result.status < 500);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    await result.body.cancel();
  }
  const stamp = await witness({ mode: 'create' }, disabled);
  assert.ok(await witness({ mode: 'existing' }, disabled) === stamp);
});

test('adding a key to a legacy witness cannot convert or replace its database', async t => {
  const { witness, database, identity } = await fixture(t);
  const stamp = await witness({ mode: 'create' }, () => {});
  const before = digest(database);
  await witness({ mode: 'existing', signer: identity('new.pem') });
  assert.equal(digest(database), before);
  assert.ok(await witness({ mode: 'existing' }, () => {}) === stamp);
});

test('G6 signer receives one read grant and the isolated subscriber only its own storage', async t => {
  const { root, server, database, identity, witness } = await fixture(t);
  const signer = identity('feed.pem');
  const before = digest(signer.path);
  await witness({ mode: 'create', signer, deny: true });
  assert.ok(!existsSync(database));
  const replica = join(root, 'subscriber');
  mkdirSync(replica, { mode: 0o700 });
  function subscribe(mode, pin) {
    // New process on each open. No W database, signing key or assistant grant.
    const child = spawnSync(process.execPath, [
      '--permission', '--allow-fs-read=' + server, '--allow-fs-read=' + replica,
      '--allow-fs-write=' + replica, '--input-type=module', '--eval', `
        import { openFeedReplica } from './sync/feed.mjs';
        import { readFileSync } from 'node:fs';
        const config = JSON.parse(readFileSync(0, 'utf8'));
        const replica = openFeedReplica(config);
        try {
          if (replica.status().ready !== false) throw new Error();
          const status = await replica.step();
          if (!status.ready || status.after !== 0 || status.tip !== 0) throw new Error();
        } finally {
          replica.close();
        }
      `,
    ], {
      cwd: server, env: {}, timeout: 8000, maxBuffer: 4096,
      input: JSON.stringify({ path: join(replica, 'replica.sqlite'), mode, pin }),
    });
    assert.ok(child.status === 0 && !child.stdout.length && !child.stderr.length, 'isolated subscriber failed');
    assert.equal(statSync(join(replica, 'replica.sqlite')).mode & 0o777, 0o600);
  }
  const stamp = await witness({ mode: 'create', signer }, pin => subscribe('create', pin));
  const stored = digest(database);
  await witness({ mode: 'existing' });
  await witness({ mode: 'existing', signer: identity('other.pem') });
  assert.equal(digest(database), stored);
  const reopened = await witness({ mode: 'existing', signer }, pin => subscribe('existing', pin));
  assert.ok(reopened === stamp);
  assert.equal(digest(signer.path), before);
});

// No fake timers, operator polling, extra writes or production test flags.
// Only read the CLI's reports until the real idle timer causes it to advance.
test('G6 idle CLI discovers a last withdrawal and resumes the same subscription',
  { timeout: 35000 }, async t => {
    const { root, server, client, identity, witness } = await fixture(t);
    const { createOwner, signPost, toHead } = await load(client, 'core/index.mjs');
    const { observeWitness } = await load(client, 'transport/witness.mjs');
    const { openFeedReplica } = await load(server, 'sync/feed.mjs');
    const { readFeed } = await load(server, 'transport/feed.mjs');
    const signer = identity('feed.pem');
    const dir = join(root, 'periodic');
    const path = join(dir, 'replica.sqlite');
    mkdirSync(dir, { mode: 0o700 });

    async function periodic(pin, mode, run) {
      const child = spawn(process.execPath, [
        '--permission', '--allow-fs-read=' + server,
        '--allow-fs-read=' + dir, '--allow-fs-write=' + dir,
        'sync/feed-run.mjs', '--db', path, '--mode', mode, '--node', pin.node,
        '--pair=' + pin.pair, '--stamp=' + pin.stamp, '--key=' + pin.key,
      ], { cwd: server, env: {}, stdio: ['ignore', 'pipe', 'pipe'], timeout: 18000, killSignal: 'SIGKILL' });
      const closed = once(child, 'close');
      let errors = 0;
      child.stderr.on('data', data => { errors += data.length; });
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      async function report(after) {
        const { done, value } = await lines.next();
        assert.ok(!done && value.length <= 512, 'missing periodic status');
        const row = JSON.parse(value);
        assert.deepEqual(Object.keys(row).sort(), ['after', 'failures', 'ready', 'tip', 'until', 'wait']);
        assert.ok(row.ready === true && row.after === after && row.tip === after
          && row.failures === 0 && row.wait === 10000 && row.until > Date.now());
        return row.until;
      }
      try {
        const until = await run(report);
        child.kill('SIGTERM');
        assert.deepEqual(await closed, [0, null]);
        assert.equal(errors, 0);
        return until;
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
      }
    }

    await witness({ mode: 'create', signer, timeout: 29000 }, async pin => {
      const { node, stamp, pair } = pin;
      const { owner, privateKey } = createOwner();
      const head = toHead(signPost({ action: 'withdraw', pair, owner, id: 'last', version: 2 }, privateKey));
      const until = await periodic(pin, 'create', async report => {
        await report(0);
        const started = performance.now();
        assert.ok(await observeWitness({ node, stamp }, head));
        const advanced = await report(1);
        const elapsed = Math.round(performance.now() - started);
        assert.ok(elapsed >= 9000 && elapsed < 18000, 'expected the next real idle cycle');
        t.diagnostic('idle advance in ' + elapsed + ' ms');
        return advanced;
      });

      // Check the durable checkpoint offline before the CLI can refresh it.
      const saved = openFeedReplica({ path, mode: 'existing', pin });
      try {
        const prior = saved.status();
        assert.ok(!prior.ready && prior.after === 1 && prior.tip === 1 && prior.until === until);
      } finally {
        saved.close();
      }
      const fresh = await periodic(pin, 'existing', report => report(1));
      assert.ok(fresh > until, 'reopen must verify a new statement');
      const page = await readFeed(pin, { mode: 'delta', after: 0, base: 0 });
      assert.ok(page.tip === 1 && page.items.length === 1 && page.items[0].kind === 'withdrawn');
    });
  });
