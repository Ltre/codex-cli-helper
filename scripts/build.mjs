import { build } from 'esbuild';
import { build as viteBuild } from 'vite';
import { mkdir } from 'node:fs/promises';
await mkdir('dist/server', { recursive: true });
await build({ entryPoints: ['apps/server/entry.ts'], bundle: true, platform: 'node', target: 'node22', format: 'esm', packages: 'external', outfile: 'dist/server/entry.js', sourcemap: true });
await viteBuild({ configFile: 'apps/web/vite.config.ts' });
