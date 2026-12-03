/**
 * Path: ios/web/src/unused-backend.ts
 * Used by: the build script (ios/web/build), which puts it in place of the WebAssembly highlighters.
 * Purpose: The viewer highlights with Shiki's JavaScript engine only, so the WebAssembly backends never ship.
 */

throw new Error('This highlighter backend is not bundled in the app; use the default Shiki JavaScript engine.');
