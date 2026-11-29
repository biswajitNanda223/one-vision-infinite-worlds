import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `/v1/*` is proxied to the platform so the browser sees ONE origin. The browser only ever holds
// its OIDC token: repository credentials live in the server and never reach this app.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    proxy: { "/v1": { target: process.env["PLATFORM_API"] ?? "http://localhost:3003" } },
  },
});
