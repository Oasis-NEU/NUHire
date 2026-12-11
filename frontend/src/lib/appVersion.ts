import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Read from disk on the server, not imported, so the browser never gets the
// rest of package.json. `npm run version:set` keeps it in sync with the root.
export const APP_VERSION: string = JSON.parse(
  readFileSync(join(process.cwd(), 'package.json'), 'utf8')
).version;
