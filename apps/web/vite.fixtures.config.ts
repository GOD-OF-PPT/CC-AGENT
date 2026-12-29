import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const require = createRequire(import.meta.url);
const webRootDir = path.dirname(fileURLToPath(import.meta.url));

function mermaidStaticVendorPlugin(): Plugin {
  const resolveMermaidMinPath = () =>
    path.resolve(path.dirname(require.resolve('mermaid/package.json')), 'dist', 'mermaid.min.js');

  return {
    name: 'cc-mermaid-static-vendor-fixtures',
    configureServer(server) {
      server.middlewares.use('/vendor/mermaid.min.js', (_req, res) => {
        const filePath = resolveMermaidMinPath();
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        fs.createReadStream(filePath).pipe(res);
      });
    },
    closeBundle() {
      const src = resolveMermaidMinPath();
      const destDir = path.resolve(webRootDir, 'dist-fixtures', 'vendor');
      fs.mkdirSync(destDir, { recursive: true });
      fs.copyFileSync(src, path.join(destDir, 'mermaid.min.js'));
    },
  };
}

export default defineConfig({
  plugins: [react(), mermaidStaticVendorPlugin()],
  server: {
    port: 5179,
  },
  preview: {
    port: 4179,
  },
  build: {
    outDir: 'dist-fixtures',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(webRootDir, 'fixtures.html'),
    },
  },
});
