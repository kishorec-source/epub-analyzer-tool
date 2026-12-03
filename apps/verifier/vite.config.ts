import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  root: 'src/client',
  build: { outDir: '../../dist/client', emptyOutDir: true },
  server: {
    port: 5174,
    proxy: {
      '^/api(?:/|$)': 'http://localhost:4001',
      '^/auth(?:/|$)': 'http://localhost:4001',
    },
  },
});
