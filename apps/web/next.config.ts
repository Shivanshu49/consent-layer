import { join } from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // No page uses next/image: without its optimizer /_next/image (which skips proxy.ts) answers 404.
  // And no cache folder: Next would make one first, which our read-only image refuses, with an error
  // in the log for each request.
  images: { unoptimized: true, maximumDiskCacheSize: 0 },
  // Only for our image (Dockerfile): one folder with the server and just the packages it loads.
  ...(process.env.CONSENT_CONTAINER === "1"
    ? {
        output: "standalone",
        outputFileTracingRoot: join(import.meta.dirname, "..", ".."),
      }
    : {}),
  experimental: {
    // Past this Next forwards a body cut short; proxy.ts refuses anything larger first (413).
    proxyClientMaxBodySize: "128kb",
  },
};

export default nextConfig;
