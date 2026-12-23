import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
export default defineConfig({ root: path.resolve('apps/web'), plugins: [vue()], build: { outDir: path.resolve('dist/web'), emptyOutDir: true, manifest: true }, server: { host: '127.0.0.1', proxy: { '/api': 'http://127.0.0.1:3210', '/socket.io': { target: 'http://127.0.0.1:3210', ws: true } } } });
