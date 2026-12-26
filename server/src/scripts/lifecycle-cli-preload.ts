import '../composition.js';
import '../http-lifecycle.js';
import { waitForTestParent } from './child-process-fixtures.js';

// Warm the CLI's module graph before starting the clock for bind and cleanup.
await waitForTestParent();
