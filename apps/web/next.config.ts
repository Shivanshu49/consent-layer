import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // No page uses next/image: without its optimizer /_next/image (which skips proxy.ts) answers 404.
  images: { unoptimized: true },
  experimental: {
    // Past this Next forwards a body cut short; proxy.ts refuses anything larger first (413).
    proxyClientMaxBodySize: "128kb",
  },
};

export default nextConfig;
