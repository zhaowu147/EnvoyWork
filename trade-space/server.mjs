import { parseArgs } from 'node:util';
import { start } from './gateway/index.mjs';

function options() {
  const fields = ['dir', 'mode', 'reviewer', 'port'];
  const optional = ['escrow-dir', 'arbitrator', 'rules'];
  const { values } = parseArgs({
    options: Object.fromEntries([...fields, ...optional].map(name => [name, { type: 'string', multiple: true }])),
    strict: true, allowPositionals: false,
  });
  if (fields.some(name => values[name]?.length !== 1)
      || optional.some(name => values[name]?.length > 1)
      || !/^(?:0|[1-9][0-9]{0,4})$/.test(values.port[0])) {
    throw Object.assign(new Error('INVALID'), { code: 'INVALID' });
  }
  return {
    dir: values.dir[0], mode: values.mode[0], reviewer: values.reviewer[0], port: Number(values.port[0]),
    escrowDir: values['escrow-dir']?.[0], arbitrator: values.arbitrator?.[0], rules: values.rules?.[0],
  };
}

function fail(code) {
  process.stderr.write(JSON.stringify({ ok: false, error: code }) + '\n');
  process.exitCode = 1;
}

try {
  const service = await start(options());
  const stop = () => service.close().catch(() => fail('UNAVAILABLE'));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.stdout.write(JSON.stringify({ origin: service.origin, provider: service.provider }) + '\n');
} catch (error) {
  const code = error.code;
  if (['INVALID', 'DENIED', 'CONFLICT', 'LIMIT', 'NOT_FOUND'].includes(code)) fail(code);
  else if (code?.startsWith('ERR_PARSE_ARGS_')) fail('INVALID');
  else fail('UNAVAILABLE');
}
