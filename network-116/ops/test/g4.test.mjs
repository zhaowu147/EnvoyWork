// G4 starts with a bounded local configuration check, no witness lookup.
// A paired store may bind once. Invalid options must fail before opening a
// database. After bind, even a failed listen releases locks but keeps the pin.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRelay } from '../../test/relay.mjs';
import { parseOptions } from '../run.mjs';
import { launch } from './cli.mjs';

const pin = (node, stamp) => ['--witness', node, '--witness-stamp', stamp];
const newStamp = () => randomBytes(16).toString('base64url');

test('CLI accepts only a complete independent witness pin on a paired origin', () => {
  const base = ['--db', 'posts', '--origin', 'http://127.0.0.1:31001'];
  const pair = [...base, '--peer', 'http://127.0.0.1:31002'];
  const node = 'http://127.0.0.1:31003';
  // A canonical random instance can start with two dashes.
  const stamp = '--' + newStamp().slice(2);
  const full = pin(node, stamp);
  assert.ok(!Object.hasOwn(parseOptions(pair), 'witness'));
  const parsed = parseOptions([...pair, ...full, '--batch-read', 'on']).witness;
  assert.ok(parsed.node === node && parsed.stamp === stamp);
  const invalid = args => assert.throws(() => parseOptions(args), /^Error: INVALID_OPTIONS$/);
  invalid([...base, ...full]);
  invalid([...base, '--mesh', 'mesh', ...full]);
  for (const suffix of [
    full.slice(0, 2), full.slice(2), [...full, ...full],
    pin(base.at(-1), stamp), pin(pair.at(-1), stamp), pin(node + '/', stamp),
    pin('http://example.invalid', stamp), pin(node + '/path', stamp),
    pin(node, stamp + '=='), pin(node, stamp.slice(1)), pin(node, stamp.slice(0, 21) + 'B'),
    pin(node, '+' + stamp.slice(1)),
  ]) invalid([...pair, ...suffix]);
});

for (const occupied of [false, true]) {
  test('CLI retains upgraded binding after ' + (occupied ? 'listen failure' : 'shutdown'), async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ew116-g4-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { url: origin } = await openRelay(t);
    const { url: peer } = await openRelay(t);
    const { url: node } = await openRelay(t);
    const { url: other } = await openRelay(t);
    const stamp = newStamp();
    const base = ['--db', join(root, 'posts'), '--origin', origin, '--peer', peer, '--mesh', join(root, 'mesh')];
    const existing = [...base, '--store-mode', 'existing'];
    const bound = [...existing, ...pin(node, stamp)];
    const reject = args => launch(root, args, true);
    async function startStop(args) {
      const service = await launch(root, args);
      assert.ok(await service.stop() === '', 'unexpected diagnostics');
    }
    await reject([...base, '--witness', node]);
    assert.equal(readdirSync(root).length, 0);
    await startStop(base);
    if (occupied) await reject([...bound, '--port', new URL(origin).port]);
    else await startStop(bound);
    await reject(base);
    await reject(existing);
    await reject([...existing, ...pin(other, stamp)]);
    await reject([...existing, ...pin(node, newStamp())]);
    await startStop(bound);
  });
}
