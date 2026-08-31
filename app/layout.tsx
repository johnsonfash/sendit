import type { Metadata, Viewport } from 'next';
import { GeistSans } from 'geist/font/sans';
import { GeistMono } from 'geist/font/mono';
import './globals.css';

export const metadata: Metadata = {
  title: 'sendit — send files to any device',
  description:
    'Send files between phones and computers on the same Wi-Fi. No app, no cloud, no mobile data.',
  applicationName: 'sendit',
  appleWebApp: { capable: true, title: 'sendit', statusBarStyle: 'black-translucent' },
  manifest: '/manifest.webmanifest',
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: dark)', color: '#0a0a0b' },
    { media: '(prefers-color-scheme: light)', color: '#f7f7f8' },
  ],
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  // Required for env(safe-area-inset-*), which we also use to tell a
  // Dynamic Island iPhone from a notched one.
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
