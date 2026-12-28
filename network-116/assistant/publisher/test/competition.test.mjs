import assert from 'node:assert/strict';
import test from 'node:test';
import { draft, edit, error, fixture } from './support.mjs';

function rejectSubmit() {
  throw error();
}

function signedUpdate(host, original, text, version) {
  return host.sign({ ...original.body, text, version });
}

test('another assistant changes the base during confirmation, then the directory replays stale data', async () => {
  const { publisher, host, posts, submitted } = fixture();
  const { id } = await publisher().publish(draft);
  const first = posts.get(id);
  const update = signedUpdate(host, first, 'another assistant', 2);
  const result = await publisher(() => {
    posts.set(id, update);
    return true;
  }).edit(id, edit);
  assert.equal(result.status, 'conflict');
  assert.equal(submitted.length, 1);
  posts.set(id, first);
  let calls = 0;
  const next = publisher(preview => {
    calls++;
    assert.equal(preview.original.version, 2);
    assert.equal(preview.original.text, update.body.text);
    return true;
  });
  assert.equal((await next.edit(id, edit)).status, 'conflict');
  assert.equal(calls, 0);
  posts.set(id, update);
  assert.equal((await next.edit(id, edit)).version, 3);
  assert.equal(calls, 1);
  assert.equal(submitted.length, 2);
});

test('two independently opened views of the same host cannot both commit competing edits', async () => {
  const { publisher, host, submitted, posts } = fixture();
  const { id } = await publisher().publish(draft);
  const both = Promise.withResolvers();
  let count = 0;
  async function sign(body) {
    const record = host.sign(body);
    if (++count === 2) both.resolve();
    await both.promise;
    return record;
  }
  const left = publisher(() => true, { ...host, sign });
  const right = publisher(() => true, { ...host, sign });
  const results = await Promise.all([left.edit(id, edit), right.edit(id, { ...edit, text: '別の文' })]);
  assert.deepEqual(results.map(r => r.status).sort(), ['conflict', 'published']);
  assert.equal(submitted.length, 2);
  assert.equal(posts.get(id).body.version, 2);
  assert.equal((await publisher().list())[0].version, 2);
});

test('concurrent retries share one CAS budget and do not sign again', async () => {
  const { publisher, host, faults, submitted, log } = fixture();
  faults.before = rejectSubmit;
  const { id } = await publisher().publish(draft);
  delete faults.before;
  const outcomes = await Promise.all([
    publisher(() => true, { ...host }).resume(id, { retry: true }),
    publisher(() => true, { ...host }).resume(id, { retry: true }),
  ]);
  assert.deepEqual(outcomes.map(r => r.status).sort(), ['conflict', 'published']);
  assert.equal(submitted.length, 2);
  assert.equal(log.filter(name => name === 'sign').length, 1);
});

test('retry is forbidden after a different same-version update or a signed withdrawal', async () => {
  for (const action of ['edit', 'withdraw']) {
    const { publisher, host, faults, posts, submitted } = fixture();
    const { id, owner } = await publisher().publish(draft);
    const base = posts.get(id);
    faults.before = rejectSubmit;
    assert.equal((await publisher().edit(id, edit)).status, 'pending');
    delete faults.before;
    posts.set(id, action === 'edit' ? signedUpdate(host, base, 'external', 2)
      : host.sign({ action: 'withdraw', owner, id, version: 2 }));
    assert.equal((await publisher().resume(id, { retry: true })).status, 'conflict');
    posts.set(id, base);
    assert.equal((await publisher().resume(id, { retry: true })).status, 'conflict');
    assert.equal((await publisher().edit(id, edit)).status, 'conflict');
    assert.equal(submitted.length, 2);
  }
});

test('retry requires the exact previous signed record, a changed same-version base is a conflict', async () => {
  const { publisher, host, faults, posts, submitted } = fixture();
  const { id } = await publisher().publish(draft);
  const base = posts.get(id);
  faults.before = rejectSubmit;
  await publisher().edit(id, edit);
  delete faults.before;
  posts.set(id, signedUpdate(host, base, 'different base', 1));
  assert.equal((await publisher().resume(id, { retry: true })).status, 'conflict');
  posts.set(id, base);
  assert.equal((await publisher().resume(id, { retry: true })).status, 'conflict');
  assert.equal(submitted.length, 2);
});

test('a visible edit with lost receipt is shown before an independently authorized withdrawal', async () => {
  const { publisher, host, faults, channel, submitted } = fixture();
  const { id } = await publisher().publish(draft);
  faults.after = () => { faults.read = rejectSubmit; throw error(); };
  const pending = await publisher().edit(id, edit);
  assert.equal(pending.status, 'pending');
  delete faults.after;
  delete faults.read;
  const result = await publisher(preview => {
    assert.equal(preview.original.text, edit.text);
    assert.equal(preview.original.version, 2);
    assert.equal(preview.pendingVersion, 2);
    return true;
  }).withdraw(id);
  assert.equal(result.status, 'withdrawn');
  assert.equal(result.version, 3);
  assert.equal(submitted.length, 3);
  assert.deepEqual(host.get(channel.node, id).value.prior.record, submitted[1]);
});

test('a last-moment conflict never advances again without a new decision', async () => {
  const { publisher, faults, submitted } = fixture();
  const { id } = await publisher().publish(draft);
  faults.before = () => { throw error('CONFLICT'); };
  assert.equal((await publisher().edit(id, edit)).status, 'conflict');
  faults.read = () => ({ scope: 'local', status: 'conflict', record: null });
  assert.equal((await publisher().resume(id, { retry: true })).status, 'conflict');
  assert.equal((await publisher().withdraw(id)).status, 'conflict');
  assert.equal(submitted.length, 2);
});

test('same-owner original can be verified without a local draft, only explicit authorization permits edits', async () => {
  const { publisher, host, posts } = fixture();
  const owner = host.ensureOwner();
  const id = 'existing';
  posts.set(id, host.sign({ ...draft, owner, id, action: 'publish', version: 1 }));
  const result = await publisher(preview => {
    assert.equal(preview.owner, owner);
    assert.equal(preview.original.text, draft.text);
    return true;
  }).edit(id, edit);
  assert.equal(result.status, 'published');
  assert.equal(result.version, 2);
});

test('declining a withdrawal preserves evidence that the pending edit was already visible', async () => {
  const { publisher, faults, submitted, posts } = fixture();
  const { id } = await publisher().publish(draft);
  const base = posts.get(id);
  faults.after = () => { faults.read = rejectSubmit; throw error(); };
  assert.equal((await publisher().edit(id, edit)).status, 'pending');
  delete faults.after;
  delete faults.read;
  assert.equal((await publisher(() => false).withdraw(id)).status, 'cancelled');
  assert.equal((await publisher().list())[0].status, 'published');
  posts.set(id, base);
  const stale = await publisher().resume(id, { retry: true });
  assert.equal(stale.status, 'pending');
  assert.equal(submitted.length, 2);
});

test('a conflicting replacement during a withdrawal preview never gets withdrawn silently', async () => {
  const { publisher, host, faults, submitted, posts } = fixture();
  const { id } = await publisher().publish(draft);
  faults.before = rejectSubmit;
  await publisher().edit(id, edit);
  delete faults.before;
  const changed = await publisher(() => {
    posts.set(id, submitted[1]);
    return true;
  }).withdraw(id);
  assert.equal(changed.status, 'conflict');
  assert.equal(submitted.length, 2);
  const second = await publisher(preview => {
    assert.equal(preview.original.version, 2);
    assert.equal(preview.original.text, edit.text);
    return true;
  }).withdraw(id);
  assert.equal(second.status, 'withdrawn');
  assert.equal(second.version, 3);
  assert.equal(second.owner, host.identity().owner);
});
