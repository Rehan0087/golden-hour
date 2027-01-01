import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://localhost:9000' } },
  // The server's security policy allows files from our own address only, so nothing may be embedded as data.
  build: { assetsInlineLimit: 0 },
});
