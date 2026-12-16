import type { NextConfig } from "next";

import { resolveBuildId } from "./scripts/build-id.mjs";

const nextConfig: NextConfig = {
  // The app build id (05 §6.2): the SAME value scripts/build-sw.mjs embeds
  // into public/sw.js as SW_BUILD, exposed to the client bundle so every
  // sync request carries it as `clientBuild` (sync-client.ts CLIENT_BUILD).
  env: {
    NEXT_PUBLIC_CLIENT_BUILD: resolveBuildId(),
  },
  cacheComponents: true,
  typedRoutes: true,
  reactCompiler: true,
  experimental: {
    authInterrupts: true,
    // Codespaces' proxy sends forwarded actions with Origin localhost:3000.
    ...(process.env.CODESPACES === "true"
      ? { serverActions: { allowedOrigins: ["localhost:3000"] } }
      : {}),
  },
  turbopack: {
    root: process.cwd(),
  },
  images: {
    remotePatterns: [],
  },
  // @react-pdf/renderer MUST stay external: bundled under the react-server
  // condition (Route Handlers / RSC graph) its reconciler resolves the
  // react-server build of React and crashes at render time (verified with
  // `node --conditions=react-server`). Externalized, Node loads it at runtime
  // with default conditions and it works.
  serverExternalPackages: ["@node-rs/argon2", "pino", "@react-pdf/renderer"],
  // The PDF engine's font TTFs (src/server/pdf/assets) sit outside the JS
  // module graph; pin them into every server trace so serverless bundles can
  // read them at render time (fonts.ts resolves them from process.cwd()).
  outputFileTracingIncludes: {
    "/*": ["src/server/pdf/assets/**/*"],
  },
};

export default nextConfig;
