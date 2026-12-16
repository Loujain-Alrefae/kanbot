import { initializeJsonStorage } from '../db/json-storage.js';
import { registerStorageConformance } from './storage-conformance.js';
import { testFile } from './storage-fixtures.js';

registerStorageConformance(async (t) => {
  const fixture = await testFile(t);
  const storage = await initializeJsonStorage(fixture.file);
  fixture.stores.add(storage);
  return storage;
});
