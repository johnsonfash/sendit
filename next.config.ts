import withSerwistInit from '@serwist/next';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          // The QR pairing flow needs the camera; nothing else is granted.
          { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=()' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
    ];
  },
};

const withSerwist = withSerwistInit({
  swSrc: 'app/sw.ts',
  swDest: 'public/sw.js',
  reloadOnOnline: false,
});

// Serwist's Next plugin injects a webpack config, which Turbopack refuses to
// run alongside. We only need the service worker in production builds, so dev
// keeps Turbopack and `pnpm build` runs webpack (see the "build" script).
export default process.env.NODE_ENV === 'development' ? nextConfig : withSerwist(nextConfig);
