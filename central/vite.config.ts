import { defineConfig, type ProxyOptions } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";

// The microphone only works on a secure origin, so the dev server uses
// HTTPS (self-signed) and listens on the LAN for testing from other devices.
// Set CENTRAL_HTTP=1 to use plain HTTP, which browsers treat as secure only
// on localhost.
const http = process.env.CENTRAL_HTTP === "1";

// Same as deploy/20-media-proxy.sh: /streams/… -> media server
const mediaServer = process.env.MEDIA_SERVER?.replace(/\/$/, "");
const proxy: Record<string, ProxyOptions> = mediaServer
  ? {
      "^/streams/.*/whep(/|\\?|$)": {
        target: mediaServer,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/streams/, ""),
        configure: (server) => {
          server.on("proxyRes", (res) => {
            const location = res.headers.location;
            if (location?.startsWith(`${mediaServer}/`)) res.headers.location = `/streams${location.slice(mediaServer.length)}`;
            else if (location?.startsWith("/")) res.headers.location = `/streams${location}`;
          });
        },
      },
    }
  : {};

export default defineConfig({
  plugins: http ? [] : [basicSsl()],
  server: { host: !http, proxy },
  preview: { host: !http, proxy },
});
