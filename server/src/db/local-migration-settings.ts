import { readFileSync } from 'node:fs';
import { z } from 'zod';

const settings = z.object({
  source: z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/i), bytes: z.number().int().positive() }),
  backupPath: z.string().min(1),
  localFinal: z.object({
    databaseOid: z.string().regex(/^[1-9][0-9]*$/),
    schemaOid: z.string().regex(/^[1-9][0-9]*$/),
  }),
}).strict();

export function readLocalMigrationSettings() {
  try {
    return settings.parse(JSON.parse(readFileSync(new URL('../../local-migration.local.json', import.meta.url), 'utf8')));
  } catch {
    throw Object.assign(new Error('Set up the ignored server/local-migration.local.json file.'), {
      code: 'LOCAL_FINAL_LOCAL_SETTINGS_REQUIRED',
    });
  }
}
