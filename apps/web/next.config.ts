import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  experimental: {
    // Past this Next forwards a body cut short; proxy.ts refuses anything larger first (413).
    proxyClientMaxBodySize: "128kb",
  },
};

export default nextConfig;
