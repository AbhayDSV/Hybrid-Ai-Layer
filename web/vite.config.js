import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Port 3000 matches the Cognito callback already registered
// (http://localhost:3000/auth/callback). API calls are proxied to
// the gateway so the browser stays same-origin and the Zoho OAuth
// cookie is set for localhost.
export default defineConfig({
  plugins: [react()],
  server: {
    host: "localhost",
    port: 3000,
    strictPort: true,
    proxy: {
      "/api": {
        target: process.env.GATEWAY_URL || "http://127.0.0.1:3001",
        changeOrigin: false
      }
    }
  }
});
