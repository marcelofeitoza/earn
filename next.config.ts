import { type NextConfig } from 'next';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withAxiom } = require('next-axiom');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const withPWA = require('next-pwa')({
  dest: 'public',
  disable: process.env.NODE_ENV === 'development',
  register: true,
  skipWaiting: true,
  runtimeCaching: [
    {
      urlPattern: /^\/docs-keep\//,
      handler: 'NetworkOnly',
      method: 'POST',
    },
    {
      urlPattern: /^\/docs-keep\//,
      handler: 'NetworkOnly',
      method: 'GET',
    },
  ],
});

/**
 * The Cloak demo (`/earn/cloak-demo`) runs Earn's real components against a
 * local stack with no external services. Privy cannot initialise without a
 * valid app id, so under this flag ONLY it is aliased to an offline shim -
 * which is what lets the demo render the real `WalletDrawer` instead of a
 * forked copy. Never set this in a deployed environment.
 */
const cloakDemo = process.env.NEXT_PUBLIC_CLOAK_DEMO === '1';

// Cloak's CSP additions (GCS circuits host, relay origin, blob: workers for
// in-browser proving) are only needed when the feature is actually on —
// gated on the same flag the feature itself checks, so an unset/false
// NEXT_PUBLIC_CLOAK_ENABLED yields byte-for-byte the original CSP.
const cloakEnabled = process.env.NEXT_PUBLIC_CLOAK_ENABLED === 'true';

// Both Cloak origins the browser talks to are only known at runtime, from
// their own env vars — interpolated here rather than hardcoded so local and
// staging hosts don't leak into a shipped CSP.
const cloakOriginFromEnv = (value: string | undefined): string => {
  if (!cloakEnabled || !value) return '';
  try {
    return ` ${new URL(value).origin}`;
  } catch {
    return '';
  }
};

const cloakRelayOrigin = cloakOriginFromEnv(
  process.env.NEXT_PUBLIC_CLOAK_RELAY_URL,
);

// The circuits host must be derived the same way, not hardcoded: pointing
// NEXT_PUBLIC_CLOAK_CIRCUITS_URL at a non-GCS host (a mirror, a staging
// bucket) would otherwise be silently blocked by CSP at proving time, with
// no signal that the env var was the cause. `storage.googleapis.com` stays
// in the list because that is where @cloak.dev/sdk's DEFAULT_CIRCUITS_URL
// points when the env var is unset.
const cloakCircuitsOrigin = cloakOriginFromEnv(
  process.env.NEXT_PUBLIC_CLOAK_CIRCUITS_URL,
);

/**
 * The demo talks to a validator and relay on loopback. Neither is in the
 * production CSP (correctly — nothing in a deployed build should reach
 * localhost), so the demo flag adds them. Both schemes and the websocket
 * endpoint are needed: the RPC client upgrades to ws for subscriptions.
 */
const cloakDemoConnectSrc =
  process.env.NEXT_PUBLIC_CLOAK_DEMO === '1'
    ? ' http://127.0.0.1:8899 http://localhost:8899 ws://127.0.0.1:8900' +
      ' ws://localhost:8900 http://127.0.0.1:5500 http://localhost:5500'
    : '';

const cloakConnectSrc = cloakEnabled
  ? ` https://storage.googleapis.com${cloakRelayOrigin}${cloakCircuitsOrigin}`
  : '';
const cloakWorkerSrc = cloakEnabled ? ' blob:' : '';

const baseCsp = `
  default-src 'self';
  script-src 'self' 'unsafe-inline' 'unsafe-eval' https://www.googletagmanager.com https://us-assets.i.posthog.com https://www.google-analytics.com https://challenges.cloudflare.com;
  style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com https://us.posthog.com;
  img-src 'self' blob: data: https://res.cloudinary.com https://*.googleusercontent.com https://googletagmanager.com https://dl.airtable.com https://*.airtableusercontent.com;
  connect-src 'self' blob:  https://auth.privy.io https://*.rpc.privy.systems https://api.mainnet-beta.solana.com https://api.devnet.solana.com https://api.testnet.solana.com https://us.i.posthog.com https://app.posthog.com https://internal-j.posthog.com https://us.posthog.com https://*.helius-rpc.com wss://mainnet.helius-rpc.com https://ipapi.co wss://earn-vibe-production.up.railway.app https://verify.walletconnect.com https://verify.walletconnect.org https://res.cloudinary.com https://api.cloudinary.com https://www.google-analytics.com https://privy.earn.superteam.fun${cloakConnectSrc}${cloakDemoConnectSrc};
  media-src 'self' blob: data: https://res.cloudinary.com;
  font-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com;
  object-src 'none';
  base-uri 'self';
  form-action 'self';
  child-src 'self' https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org https://privy.earn.superteam.fun https://loom.com https://www.loom.com;
  frame-src 'self' https://auth.privy.io https://*.sumsub.com https://verify.walletconnect.com https://verify.walletconnect.org https://www.youtube.com https://challenges.cloudflare.com https://privy.earn.superteam.fun https://res.cloudinary.com https://airtable.com https://*.airtable.com https://loom.com https://www.loom.com;
  frame-ancestors 'self' https://*.sumsub.com;
  worker-src 'self'${cloakWorkerSrc};
  manifest-src 'self';
  ${process.env.NODE_ENV === 'production' ? 'upgrade-insecure-requests;' : ''}
`;

const csp = baseCsp.replace(/\s{2,}/g, ' ').trim();

const nextConfig: NextConfig = {
  turbopack: {
    resolveAlias: {
      ...(cloakDemo
        ? {
            '@privy-io/react-auth': './src/shims/demo/privy-react-auth.tsx',
            '@privy-io/react-auth/solana':
              './src/shims/demo/privy-react-auth-solana.ts',
          }
        : {}),
      '@walletconnect/logger': './src/shims/walletconnect-logger.ts',
      pino: 'pino/browser',
      // @cloak.dev/sdk's proving path needs snarkjs/ffjavascript's browser
      // ESM builds; their default (Node) entries pull in `web-worker`'s
      // Node implementation, which crashes in the browser.
      snarkjs: 'snarkjs/build/browser.esm.js',
      ffjavascript: 'ffjavascript/build/browser.esm.js',
    },
  },
  poweredByHeader: false,
  trailingSlash: true,
  reactStrictMode: true,
  reactCompiler: false,
  images: {
    minimumCacheTTL: 86400,
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'res.cloudinary.com',
        pathname: '**',
      },
      {
        protocol: 'https',
        hostname: '*.googleusercontent.com',
        pathname: '**',
      },
    ],
    formats: ['image/avif', 'image/webp'],
  },
  experimental: {
    // turbopackFileSystemCacheForDev: true,
    optimizePackageImports: [
      '@privy-io/react-auth',
      '@privy-io/node',
      '@radix-ui/react-*',
      '@solana/*',
      '@tanstack/react-query',
      '@tiptap/*',
      'ai',
      'cmdk',
      'dayjs',
      'embla-carousel-autoplay',
      'embla-carousel-react',
      'flag-icons',
      'jotai',
      'lowlight',
      'lucide-react',
      'nprogress',
      'posthog-js',
      'react-day-picker',
      'react-hook-form',
      'react-select',
      'sonner',
      'tailwind-merge',
      'typescript-cookie',
      'vaul',
      'zod',
    ],
  },
  serverExternalPackages: ['isomorphic-dompurify', 'jsdom', 'parse5'],
  async headers() {
    const headers = [];

    headers.push({
      source: '/:path*',
      headers: [
        { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        { key: 'Content-Security-Policy', value: csp },
      ],
    });

    const isPreviewEnv =
      process.env.VERCEL_ENV === 'preview' ||
      process.env.NEXT_PUBLIC_VERCEL_ENV === 'preview';

    if (isPreviewEnv) {
      headers.push({
        source: '/:path*',
        headers: [{ key: 'X-Robots-Tag', value: 'noindex' }],
      });
    }

    headers.push({
      source: '/sitemap/:path*.xml',
      headers: [
        {
          key: 'Content-Type',
          value: 'application/xml; charset=UTF-8',
        },
        {
          key: 'Cache-Control',
          value:
            'public, max-age=86400, s-maxage=86400, stale-while-revalidate=86400, stale-if-error=86400',
        },
      ],
    });

    headers.push({
      source: '/',
      headers: [
        {
          key: 'Link',
          value:
            '</assets/banner/banner-mobile.avif>; rel=preload; as=image; type=image/avif; fetchpriority=high; media="(max-width: 639px)", </assets/banner/banner.avif>; rel=preload; as=image; type=image/avif; fetchpriority=high; media="(min-width: 640px)"',
        },
      ],
    });

    headers.push({
      source: '/assets/banner/:path*',
      headers: [
        {
          key: 'Cache-Control',
          value: 'public, max-age=31536000, immutable',
        },
      ],
    });

    return headers;
  },
  async redirects() {
    return [
      {
        source: '/earn/api/email/unsubscribe/:path*',
        destination: '/api/email/unsubscribe/:path*',
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: '/docs-keep/static/:path*',
        destination: 'https://us-assets.i.posthog.com/static/:path*',
      },
      {
        source: '/docs-keep/:path*',
        destination: 'https://us.i.posthog.com/:path*',
      },
      {
        source: '/api/geo/world.geojson',
        destination:
          'https://raw.githubusercontent.com/holtzy/D3-graph-gallery/master/DATA/world.geojson',
      },
      {
        source: '/cdn/coinmarketcap/:path*',
        destination: 'https://s2.coinmarketcap.com/:path*',
      },
      {
        source: '/cdn/bnbstatic/:path*',
        destination: 'https://bin.bnbstatic.com/:path*',
      },
      {
        source: '/cdn/solscan/:path*',
        destination: 'https://statics.solscan.io/:path*',
      },
      {
        source: '/cdn/coingecko/:path*',
        destination: 'https://assets.coingecko.com/:path*',
      },
      {
        source: '/cdn/github/:path*',
        destination: 'https://avatars.githubusercontent.com/:path*',
      },
      {
        source: '/cdn/phantom/:path*',
        destination: 'https://api.phantom.app/:path*',
      },
      {
        source: '/cdn/arweave/:path*',
        destination: 'https://arweave.net/:path*',
      },
      {
        source: '/cdn/ipfs-io/:path*',
        destination: 'https://ipfs.io/:path*',
      },
      {
        source: '/cdn/imagedelivery/:path*',
        destination: 'https://imagedelivery.net/:path*',
      },
    ];
  },
  skipTrailingSlashRedirect: true,
  logging: {
    // @ts-ignore — valid option, missing from Next.js type definitions
    browserToTerminal: true,
  },
};

const combinedConfig = withAxiom(withPWA(nextConfig));

module.exports = combinedConfig;
