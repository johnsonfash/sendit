'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { Button, Spinner } from './ui';
import type { Engine } from '@/lib/transfer/engine';
import { buildPairUrl } from '@/lib/signaling/qr';

type Step = 'making' | 'show-offer' | 'scan-answer' | 'scan-offer' | 'show-answer' | 'linking' | 'done';

/** Answer QRs expire: the far side's ICE gives up if we dawdle. */
const ANSWER_WINDOW_MS = 60000;

export function QrPair({
  engine,
  mode,
  initialPayload,
  onDone,
  onCancel,
}: {
  engine: Engine;
  mode: 'invite' | 'join';
  /** Payload from a `#o=` link, i.e. the phone's own camera already scanned it. */
  initialPayload?: string | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [step, setStep] = useState<Step>(
    mode === 'invite' ? 'making' : initialPayload ? 'making' : 'scan-offer',
  );
  // The inviter is already scanning while it shows its code, so an answer can
  // arrive in the 'show-offer' step too.
  const [payload, setPayload] = useState('');
  const [error, setError] = useState<string | null>(null);

  // ── Invite side: build the offer immediately.
  useEffect(() => {
    if (mode !== 'invite') return;
    let alive = true;
    engine
      .createOfflineOffer()
      .then((p) => {
        if (!alive) return;
        setPayload(p);
        setStep('show-offer');
      })
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [engine, mode]);

  const waitForLink = useCallback(async () => {
    setStep('linking');
    try {
      await engine.offlineReady();
      setStep('done');
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not connect.');
    }
  }, [engine, onDone]);

  // Arriving from a scanned link means the invite is already in hand. Asking
  // the user to scan the very same code a second time was pure friction.
  useEffect(() => {
    if (mode !== 'join' || !initialPayload) return;
    let alive = true;
    engine
      .answerOffline(initialPayload)
      .then((answer) => {
        if (!alive) return;
        setPayload(answer);
        setStep('show-answer');
        void waitForLink();
      })
      .catch((e: Error) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [engine, mode, initialPayload, waitForLink]);

  const onScan = useCallback(
    async (text: string) => {
      try {
        if (step === 'show-offer' || step === 'scan-answer') {
          await engine.completeOffline(text);
          void waitForLink();
        } else if (step === 'scan-offer') {
          const answer = await engine.answerOffline(text);
          setPayload(answer);
          setStep('show-answer');
          void waitForLink();
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'That code did not work.');
      }
    },
    [engine, step, waitForLink],
  );

  if (error) {
    return (
      <div className="space-y-4 text-center">
        <p className="text-[15px] text-[var(--danger)]">{error}</p>
        <Button variant="primary" full onClick={onCancel}>
          Start over
        </Button>
      </div>
    );
  }

  if (step === 'making' || step === 'linking') {
    return (
      <div className="flex flex-col items-center gap-3 py-10">
        <Spinner />
        <p className="text-[14px] text-[var(--muted)]">
          {step === 'making' ? 'Preparing invite…' : 'Connecting…'}
        </p>
      </div>
    );
  }

  // Inviter: show the code and watch for the reply simultaneously. The far
  // side's answer is only valid for a few seconds, so making the user notice a
  // button and tap it was losing the race almost every time.
  if (step === 'show-offer') {
    return (
      <div className="space-y-4">
        <Header
          step={1}
          title="Scan this with the other device"
          hint="Point the other phone’s camera at this code — it opens sendit automatically."
        />
        <QrCanvas text={buildPairUrl(origin(), payload)} />
        <div className="rounded-2xl bg-[var(--surface-2)] p-3">
          <p className="mb-2 text-center text-[13px] text-[var(--muted)]">
            Then hold their reply code up to this camera — it connects on its own.
          </p>
          <Scanner onResult={onScan} compact />
        </div>
        <Button variant="quiet" full onClick={onCancel}>
          Cancel
        </Button>
      </div>
    );
  }

  if (step === 'show-answer') {
    return (
      <div className="space-y-4">
        <Header
          step={2}
          title="Show this back"
          hint="Hold this up to the first device — it is already watching for it."
        />
        <QrCanvas text={buildPairUrl(origin(), payload)} />
        <Countdown from={ANSWER_WINDOW_MS / 1000} />
        <Button variant="quiet" full onClick={onCancel}>
          Cancel
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Header
        step={step === 'scan-offer' ? 1 : 2}
        title={step === 'scan-offer' ? 'Scan their invite' : 'Scan their reply'}
        hint="Hold the other device’s code inside the frame."
      />
      <Scanner onResult={onScan} />
      <Button variant="quiet" full onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

/** The far side's ICE gives up if the answer isn't scanned in time. */
function Countdown({ from }: { from: number }) {
  const [left, setLeft] = useState(from);
  useEffect(() => {
    const t = setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <p className="text-center text-[13px] tabular-nums text-[var(--muted)]">Expires in {left}s</p>
  );
}

function origin() {
  return typeof window === 'undefined' ? '' : window.location.origin;
}

function Header({ step, title, hint }: { step: number; title: string; hint: string }) {
  return (
    <div className="space-y-1 text-center">
      <p className="text-[12px] uppercase tracking-wide text-[var(--muted)]">Step {step} of 2</p>
      <h2 className="text-[20px] font-semibold">{title}</h2>
      <p className="text-[13px] text-[var(--muted)]">{hint}</p>
    </div>
  );
}

/** Always black on white, whatever the theme — scanners need the contrast. */
function QrCanvas({ text }: { text: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    QRCode.toCanvas(canvas, text, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 288,
      color: { dark: '#000000', light: '#ffffff' },
    }).catch(() => setFailed(true));
  }, [text]);

  if (failed) {
    return (
      <p className="rounded-2xl bg-[var(--surface-2)] p-4 text-center text-[13px] text-[var(--danger)]">
        Could not draw the code.
      </p>
    );
  }

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="rounded-3xl bg-white p-4">
        <canvas ref={ref} className="block h-[288px] w-[288px]" />
      </div>
      <p className="text-[12px] text-[var(--muted)]">Turn your brightness up if it won’t scan.</p>
    </div>
  );
}

function Scanner({
  onResult,
  compact = false,
}: {
  onResult: (text: string) => void;
  compact?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const firedRef = useRef(false);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let raf = 0;
    let last = 0;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const scan = (t: number) => {
      raf = requestAnimationFrame(scan);
      const video = videoRef.current;
      if (!video || !ctx || firedRef.current) return;
      if (t - last < 100) return; // ~10 fps is plenty and keeps the phone cool
      last = t;
      if (video.readyState !== video.HAVE_ENOUGH_DATA) return;

      const w = video.videoWidth;
      const h = video.videoHeight;
      if (!w || !h) return;
      canvas.width = w;
      canvas.height = h;
      ctx.drawImage(video, 0, 0, w, h);
      const hit = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, {
        inversionAttempts: 'dontInvert',
      });
      if (hit?.data) {
        firedRef.current = true;
        navigator.vibrate?.(30);
        onResult(hit.data);
      }
    };

    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } } })
      .then((s) => {
        stream = s;
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = s;
        void video.play();
        raf = requestAnimationFrame(scan);
      })
      .catch(() =>
        setError('Camera unavailable. Allow camera access, or pair using a code instead.'),
      );

    return () => {
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, [onResult]);

  if (error) {
    return (
      <p className="rounded-2xl bg-[var(--surface-2)] p-4 text-center text-[14px] text-[var(--warn)]">
        {error}
      </p>
    );
  }

  return (
    <div
      className={`relative mx-auto overflow-hidden rounded-2xl bg-black ${
        compact ? 'aspect-video w-full max-w-[260px]' : 'aspect-square w-full max-w-[320px]'
      }`}
    >
      <video ref={videoRef} playsInline muted className="h-full w-full object-cover" />
      <div className="pointer-events-none absolute inset-8 rounded-2xl border-2 border-white/70" />
    </div>
  );
}
