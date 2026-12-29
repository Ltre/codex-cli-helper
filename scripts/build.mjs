import { build } from 'esbuild';
import { build as viteBuild } from 'vite';
import { copyFile, mkdir } from 'node:fs/promises';
await mkdir('dist/server', { recursive: true });
await build({ entryPoints: ['apps/server/entry.ts'], bundle: true, platform: 'node', target: 'node22', format: 'esm', packages: 'external', outfile: 'dist/server/entry.js', sourcemap: true });
await build({ entryPoints: ['apps/workflow/index.ts'], bundle: true, platform: 'node', target: 'node22', format: 'esm', packages: 'external', outfile: 'dist/server/workflow.js', sourcemap: true });
await copyFile('apps/server/customer-terminal.py', 'dist/server/customer-terminal.py');
await copyFile('doc/usage/web-codex-prompt/path-base-on-CODEX_UPLOAD/path-base-on-CODEX_UPLOAD v3.md', 'dist/server/path-base-on-CODEX_UPLOAD v3.md');
await viteBuild({ configFile: 'apps/web/vite.config.ts' });
await build({ entryPoints: ['apps/web/src/webview-runtime.ts'], bundle: true, platform: 'browser', target: 'es2022',
  format: 'iife', outfile: 'dist/web/_webview/runtime.js', minify: true });
