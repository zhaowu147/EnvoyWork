#!/usr/bin/env node
import { run } from './client/index.mjs';

const response = await run(process.argv.slice(2));
if (!response.ok) process.exitCode = 1;
process.stdout.write(JSON.stringify(response) + '\n');
