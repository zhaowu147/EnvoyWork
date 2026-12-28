// Isolate the VM flag. Compile only, never evaluate the CLI or load a store.
import { readFileSync } from 'node:fs';
import { SourceTextModule } from 'node:vm';
import { FILES, ASSISTANT_FILES } from '../../../ops/files.mjs';

const modules = {};
for (const name of new Set([...FILES, ...ASSISTANT_FILES])) {
  if (!name.endsWith('.mjs')) continue;
  const url = new URL('../../../' + name, import.meta.url);
  const parsed = new SourceTextModule(readFileSync(url, 'utf8'), { identifier: url.href });
  modules[name] = parsed.moduleRequests?.map(request => request.specifier) ?? parsed.dependencySpecifiers;
}
process.stdout.write(JSON.stringify(modules));
