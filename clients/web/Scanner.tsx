import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
export default function Scanner({ read }: { read: (value: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let stream: MediaStream | undefined,
      closed = false,
      interval: number;
    const start = async () => {
      const media = await navigator.mediaDevices.getUserMedia({ video: true });
      if (closed) {
        media.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = media;
      const v = video.current!;
      v.srcObject = stream;
      await v.play();
      if (closed) return;
      const canvas = document.createElement('canvas'),
        ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      interval = window.setInterval(() => {
        if (!v.videoWidth) return;
        canvas.width = v.videoWidth;
        canvas.height = v.videoHeight;
        ctx.drawImage(v, 0, 0);
        const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(data, width, height, { inversionAttempts: 'dontInvert' });
        if (code?.data.startsWith('op-direct=')) {
          clearInterval(interval);
          read(code.data);
        }
      }, 220);
    };
    void start().catch(() => {
      stream?.getTracks().forEach((t) => t.stop());
      setError(true);
    });
    return () => {
      closed = true;
      clearInterval(interval);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [read]);
  return error ? (
    <p role="alert">Camera unavailable. Paste the dial code instead.</p>
  ) : (
    <video muted playsInline ref={video} />
  );
}
