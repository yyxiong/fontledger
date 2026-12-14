import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { lockfileJsonSchema } from '../src/lockfile-schema.js';

const target = resolve(process.cwd(), 'schema/font-license.lock.schema.json');
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify(lockfileJsonSchema(), null, 2)}\n`, 'utf8');
console.log(`wrote ${target}`);
