import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In development, /api calls are proxied to the backend so the
// browser stays same-origin (no CORS setup needed).
export default defineConfig({
  plugins: [react()],
  server: {
    host: "localhost",
    port: 3000,
    proxy: {
      "/api": {
        target: process.env.BACKEND_URL || "http://127.0.0.1:3001",
        changeOrigin: false
      }
    }
  }
});
