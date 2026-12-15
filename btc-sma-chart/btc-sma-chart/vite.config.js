import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { futuresApiPlugin } from './server/futures/middleware.js';

export default defineConfig({
  // futuresApiPlugin: API local del panel "Operar" (las API keys de Binance se quedan en el servidor)
  plugins: [react(), futuresApiPlugin()],
});
