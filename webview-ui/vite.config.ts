import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import htmlMinifier from 'vite-plugin-html-minifier';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

function getPackageVersion(name: string) {
  const packagePath = path.resolve(rootDir, 'node_modules', ...name.split('/'), 'package.json');
  const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));

  return packageJson.version as string;
}

const vditorVersion = getPackageVersion('vditor');

/**
 * Webview 必须把 React 等依赖打进本地产物。
 * 之前用 esm.sh CDN 时，打开项目瞬间多个侧栏同时拉外网，
 * 网络抖动或 CSP 拦截都会导致整片白屏。
 */
export default defineConfig({
  base: './',

  plugins: [
    react(),

    htmlMinifier({
      minify: {
        collapseWhitespace: true,
        removeComments: true,
        removeRedundantAttributes: true,
        removeScriptTypeAttributes: true,
        removeStyleLinkTypeAttributes: true,
        removeEmptyAttributes: true,
        useShortDoctype: true,
        minifyCSS: true,
        minifyJS: true,
      },
    }),
  ],

  define: {
    __VDITOR_CDN__: JSON.stringify(`https://cdn.jsdelivr.net/npm/vditor@${vditorVersion}`),
  },

  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@assets': fileURLToPath(new URL('./src/assets', import.meta.url)),
      '@pages': fileURLToPath(new URL('./src/pages', import.meta.url)),
      '@components': fileURLToPath(new URL('./src/components', import.meta.url)),
      '@utils': fileURLToPath(new URL('./src/utils', import.meta.url)),
      '@types': fileURLToPath(new URL('./src/types', import.meta.url)),
    },
  },

  build: {
    minify: 'terser',
    cssMinify: true,
    sourcemap: false,
    license: false,
  },
});
