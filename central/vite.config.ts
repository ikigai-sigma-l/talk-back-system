import { defineConfig } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";

// The microphone only works on a secure origin, so the dev server uses
// HTTPS (self-signed) and listens on the LAN for testing from other devices.
// Set CENTRAL_HTTP=1 to use plain HTTP, which browsers treat as secure only
// on localhost.
const http = process.env.CENTRAL_HTTP === "1";

export default defineConfig({
  plugins: http ? [] : [basicSsl()],
  server: { host: !http },
  preview: { host: !http },
});
