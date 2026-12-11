import { readFileSync } from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appVersion } from '../src/config/version';

// GET /version answers this as is. The version must be the one
// `npm run version:set` writes, and a build with no commit must say null rather
// than "" so callers can tell "unknown" from a real SHA.

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('appVersion', () => {
  it('reads the version from api/package.json', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
    expect(appVersion().version).toBe(pkg.version);
  });

  it('reports the commit the build was given', () => {
    vi.stubEnv('SOURCE_COMMIT', 'a1b2c3d');
    expect(appVersion().commit).toBe('a1b2c3d');
  });

  it('reports null when there is no commit', () => {
    vi.stubEnv('SOURCE_COMMIT', undefined);
    expect(appVersion().commit).toBeNull();
    vi.stubEnv('SOURCE_COMMIT', '');
    expect(appVersion().commit).toBeNull();
  });
});
