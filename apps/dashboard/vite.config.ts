import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the API runs separately; proxy it so the browser sees one origin.
const api = process.env.TRACEPULSE_API_URL ?? 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': api,
      '/openapi.json': api,
      '/docs': api,
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
