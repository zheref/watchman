import type { NextConfig } from 'next';

// Dashboard routes render per request. Keep private reads out of the prerender cache.
// The image optimizer is off: an authenticated GET to /_next/image would otherwise write
// optimized variants to disk, and the dashboard serves no images that need it.
const nextConfig: NextConfig = { cacheComponents: false, images: { unoptimized: true } };

export default nextConfig;
