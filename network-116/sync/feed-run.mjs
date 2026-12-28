// One private database per explicit subscription. No endpoints are discovered.
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { openFeedReplica } from './feed.mjs';

function options() {
  const args = process.argv.slice(2);
  const names = ['db', 'mode', 'node', 'pair', 'stamp', 'key'];
  // A canonical base64url digest or stamp may begin with a hyphen.
  for (const name of ['pair', 'stamp']) {
    const i = args.indexOf('--' + name);
    if (i >= 0 && args[i + 1]?.startsWith('-')) args.splice(i, 2, args[i] + '=' + args[i + 1]);
  }
  const { values, tokens } = parseArgs({
    args, tokens: true,
    options: Object.fromEntries(names.map(name => [name, { type: 'string' }])),
  });
  if (tokens.length !== names.length || Object.keys(values).length !== names.length) {
    throw new Error('INVALID_INPUT');
  }
  const { db: path, mode, node, pair, stamp, key } = values;
  return { path, mode, pin: { node, pair, stamp, key } };
}

async function run(replica) {
  const control = new AbortController();
  const stop = () => control.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.stdout.once('error', () => {
    process.exitCode = 1;
    stop();
  });
  let failures = 0;
  let reportAt = 0;
  let previous;
  try {
    while (!control.signal.aborted) {
      let state;
      try {
        state = await replica.step();
        failures = 0;
      } catch {
        state = replica.status();
        failures++;
      }
      const phase = failures ? 'retry' : state.ready ? 'current' : 'catchup';
      const wait = failures ? Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5))
        : state.ready ? 10_000 : 250;
      if (!process.stdout.writableNeedDrain && (state.ready || previous !== phase || performance.now() >= reportAt)) {
        process.stdout.write(JSON.stringify({ ...state, failures, wait }) + '\n');
        reportAt = performance.now() + 10_000;
        previous = phase;
      }
      await delay(wait, undefined, { signal: control.signal }).catch(error => {
        if (!control.signal.aborted) throw error;
      });
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    replica.close();
  }
}

try {
  await run(openFeedReplica(options()));
} catch {
  process.stderr.write('{"ready":false,"stopped":true}\n');
  process.exitCode = 1;
}
