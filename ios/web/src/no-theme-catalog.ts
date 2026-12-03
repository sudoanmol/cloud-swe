/**
 * Path: ios/web/src/no-theme-catalog.ts
 * Used by: the build script (ios/web/build), which puts it in place of the library's theme catalogs.
 * Purpose: An empty catalog, so the app ships only the two themes main.ts registers.
 */

export const themes = {
  getTheme: (): undefined => undefined,
};
