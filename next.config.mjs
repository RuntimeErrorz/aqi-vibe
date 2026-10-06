/** @type {import('next').NextConfig} */
const nextConfig = {
  output: process.env.NEXT_EXPORT === "true" ? "export" : undefined,
  images: {
    unoptimized: true,
  },
  reactStrictMode: false, // Prevents Leaflet multiple map instance initialization in dev
  env: {
    NEXT_PUBLIC_WAQI_TOKEN: process.env.NEXT_PUBLIC_WAQI_TOKEN || "REDACTED_WAQI_TOKEN_1",
  },
};

export default nextConfig;
