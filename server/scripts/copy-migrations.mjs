import { copyFile, mkdir, readdir } from 'node:fs/promises';

const source = new URL('../src/db/postgres/migrations/', import.meta.url);
const target = new URL('../dist/db/postgres/migrations/', import.meta.url);
await mkdir(target, { recursive: true });
for (const name of await readdir(source)) {
  if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name)) {
    await copyFile(new URL(name, source), new URL(name, target));
  }
}
