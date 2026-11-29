import * as esbuild from 'esbuild';

await esbuild.build({
  entryPoints: ['web/src/host.js', 'web/src/guest.js'],
  bundle: true,
  format: 'esm',
  outdir: 'web/dist',
  platform: 'browser',
  target: ['chrome110', 'safari16'],
  sourcemap: true,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});
