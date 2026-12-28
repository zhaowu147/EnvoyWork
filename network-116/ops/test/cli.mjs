import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { resolve } from 'node:path';

const project = resolve(import.meta.dirname, '../..');

// Isolate every child. A diagnostic assertion must not print its input, which
// may include a private path or an unexpected response sent to the wrong pipe.
export async function launch(root, args, rejected = false) {
  const child = spawn(process.execPath, [
    '--permission', '--allow-fs-read=' + project, '--allow-fs-read=' + root, '--allow-fs-write=' + root,
    resolve(project, 'server.mjs'), ...args,
  ], { cwd: root, env: {}, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL' });
  let out = '';
  let err = '';
  const ready = Promise.withResolvers();
  const closed = once(child, 'close');
  child.stdout.setEncoding('utf8').on('data', chunk => {
    out += chunk;
    if (out.includes('\n')) ready.resolve(true);
  });
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });

  try {
    const listening = await Promise.race([ready.promise, closed.then(() => false)]);
    if (rejected) {
      assert.ok(!listening && child.exitCode === 1 && out === '', 'unsafe configuration accepted');
      assert.ok(!err.includes(root) && (err === 'SERVICE_UNAVAILABLE\n' || err.startsWith('INVALID_OPTIONS\n')));
      return;
    }
    const proxy = args.includes('--proxy-socket');
    assert.ok(listening && (proxy ? out === 'PROXY_SOCKET_READY\n'
      : /^http:\/\/127\.0\.0\.1:[0-9]+\n$/.test(out)), 'unexpected CLI readiness');
    const initial = out;
    async function stop(signal = 'SIGTERM') {
      assert.ok(child.kill(signal), 'CLI stopped before shutdown');
      const [code, killed] = await closed;
      const expected = signal === 'SIGKILL' ? killed === signal : code === 0;
      assert.ok(expected && out === initial && !err.includes(root), 'unexpected CLI shutdown');
      return err;
    }
    const target = proxy ? { socketPath: args[args.indexOf('--proxy-socket') + 1] }
      : { hostname: '127.0.0.1', port: Number(new URL(out.trim()).port) };
    return { stop, call: (path, ...params) => exchange(target, path, ...params) };
  } catch (error) {
    child.kill('SIGKILL');
    await closed;
    throw error;
  }
}

async function exchange(target, path, input, headers = {}, status = 200) {
  const data = input === undefined ? undefined : JSON.stringify(input);
  let response;
  try {
    const req = request({
      ...target, agent: false, path, method: data ? 'POST' : 'GET',
      headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers },
      signal: AbortSignal.timeout(3000),
    });
    req.end(data);
    [response] = await once(req, 'response');
  } catch {
    assert.fail('local request failed');
  }
  assert.equal(response.statusCode, status);
  let text = '';
  for await (const part of response.setEncoding('utf8')) {
    text += part;
    assert.ok(text.length < 256 * 1024);
  }
  try {
    return JSON.parse(text);
  } catch {
    assert.fail('invalid local response');
  }
}
