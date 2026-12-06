import type { NextConfig } from 'next';

// Dashboard routes render per request. Keep private reads out of the prerender cache.
const nextConfig: NextConfig = { cacheComponents: false };

export default nextConfig;
