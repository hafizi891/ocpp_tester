import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// npm run dev: the dashboard on :5173, with /api and /socket.io sent to the backend
const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:3001';

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.DEV_PORT) || 5173,
    proxy: {
      '/api': { target: BACKEND_URL, changeOrigin: true },
      '/socket.io': { target: BACKEND_URL, ws: true, changeOrigin: true },
      '/labels': { target: BACKEND_URL, changeOrigin: true },
      '/vendor': { target: BACKEND_URL, changeOrigin: true },
    },
  },
});
