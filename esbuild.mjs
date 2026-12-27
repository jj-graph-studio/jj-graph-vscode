import { build } from 'esbuild';

await build({
  entryPoints: {
    bigGraph: 'src/webview/bigGraph.ts',
    miniGraph: 'src/webview/miniGraph.ts',
  },
  outdir: 'media',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome120'],
  sourcemap: false,
  minify: false,
});
