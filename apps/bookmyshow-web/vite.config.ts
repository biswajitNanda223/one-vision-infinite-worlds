import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In dev, `/api/*` is proxied to the BookMyShow service so the browser sees ONE origin
// (no CORS). In production, the web server (nginx) does the same proxying.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: process.env["BMS_API"] ?? "http://localhost:3001",
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});
