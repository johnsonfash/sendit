/// <reference lib="webworker" />
/**
 * Service worker.
 *
 * The whole point: after one online visit, linkit opens with no internet at
 * all. That is what makes offline QR pairing on a hotspot possible — the app
 * shell, the WebRTC layer, the QR encoder/decoder and both storage workers are
 * all precached, so nothing needs fetching when there is no network.
 */
import { defaultCache } from '@serwist/next/worker';
import type { PrecacheEntry, SerwistGlobalConfig } from 'serwist';
import { Serwist } from 'serwist';

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: defaultCache,
  fallbacks: {
    entries: [{ url: '/', matcher: ({ request }) => request.destination === 'document' }],
  },
});

serwist.addEventListeners();
