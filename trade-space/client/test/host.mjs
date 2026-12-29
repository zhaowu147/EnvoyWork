import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

export function commands(path) {
  const dir = realpathSync(path);
  async function cli(args, input = '', expected = null) {
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + root, '--allow-fs-read=' + dir, '--allow-fs-write=' + dir,
      join(root, 'cli.mjs'), ...args,
    ], { cwd: dir, env: {}, timeout: 8000 });
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    child.stdin.end(typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input));
    const [status] = await once(child, 'close');
    assert.equal(errors.length, 0);
    assert.ok(!output.includes('privateKey') && !output.includes(dir));
    const response = JSON.parse(output);
    assert.equal(response.error ?? null, expected, args[0] + ' returned ' + response.error);
    assert.equal(response.ok, !expected);
    assert.equal(status, expected ? 1 : 0);
    return response;
  }

  async function key(name) {
    const response = await cli(['keygen', '--key', name]);
    return response.result.address;
  }
  function client({ origin, provider }, name, transport = 'http', as) {
    return (args, input, error) => cli([
      ...args, '--origin', origin, '--provider', provider, '--key', name, '--transport', transport,
      ...(as ? ['--as', as] : []),
    ], input, error);
  }
  return { dir, cli, key, client };
}

export async function local(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
