// src/models/AppVersion.ts

/** What GET /version answers. */
export interface AppVersion {
  version: string;
  commit: string | null;
}
