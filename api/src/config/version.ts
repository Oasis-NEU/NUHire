// src/config/version.ts
//
// Which build is running, for GET /version: the app's version and the commit
// it was built from.

import { readFileSync } from 'fs';
import path from 'path';
import { AppVersion } from '../models/AppVersion';

// api/package.json, from src/config in development and dist/config in the
// image. `npm run version:set` keeps it in sync with the root.
const VERSION: string = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')
).version;

// SOURCE_COMMIT comes from the image build (api/dockerfile). An image built
// without one has it set to "", so empty counts as none.
export function appVersion(): AppVersion {
  return { version: VERSION, commit: process.env.SOURCE_COMMIT || null };
}
