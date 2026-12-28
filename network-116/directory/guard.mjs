// Only the public instance and preconfigured origin cross the storage boundary.
// The caller supplies the pair digest. The CLI checks all three origins differ.
import { toHead } from '../core/index.mjs';
import { origin } from '../core/wire.mjs';
import { observeWitness } from '../transport/witness.mjs';
import { decodeItem } from './replication.mjs';
import { fields, input } from './search.mjs';
import { protect, refuse } from './storage.mjs';

export function witnessPin(value) {
  fields(value, ['node', 'stamp']);
  input(Object.hasOwn(value, 'node') && Object.hasOwn(value, 'stamp'));
  const { node, stamp } = value;
  input(origin(node) && typeof stamp === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(stamp));
  return Object.freeze({ node, stamp });
}

export function guardedWrites(pair, witness, prepare, commit) {
  async function write(item, remote) {
    // decodeItem owns new, verified copies (including keywords, routes and
    // proof arrays). Never look at caller-owned objects again after this point.
    const change = decodeItem(item, pair);
    const heads = protect(() => {
      const proof = prepare(change, remote);
      // A local competing post needs the *previous* head too. It may have
      // been written before the original pair ever enabled this witness.
      return proof?.conflict ?? change.proof?.conflict
        ?? [change.proof?.expired ?? toHead(change.record)];
    });
    try {
      for (const head of heads) {
        const confirmed = await observeWitness(witness, head);
        if (confirmed !== true) refuse('UNAVAILABLE');
      }
    } catch {
      refuse('UNAVAILABLE');
    }
    // No SQLite transaction survives the await. The actual writer repeats
    // its version, terminal-state, file identity and admission checks.
    return protect(() => commit(change, remote));
  }
  return {
    submit: record => write({ record }, false),
    merge: item => write(item, true),
  };
}
