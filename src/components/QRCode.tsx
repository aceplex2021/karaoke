'use client';

import { useEffect, useRef } from 'react';

interface QRCodeProps {
  url: string;
  size?: number;
}

/**
 * Simple QR code component using qrcode library
 * For production, consider using a more robust QR code library
 */
export default function QRCode({ url, size = 200 }: QRCodeProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    // Simple QR code generation using a service or library
    // For now, we'll use a QR code API service
    // In production, use a library like 'qrcode' or 'qrcode.react'
    
    if (canvasRef.current) {
      // Using a free QR code API
      const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&data=${encodeURIComponent(url)}`;
      
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = qrUrl;
      img.onload = () => {
        const canvas = canvasRef.current;
        if (canvas) {
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.clearRect(0, 0, size, size);
            ctx.drawImage(img, 0, 0, size, size);
          }
        }
      };
    }
  }, [url, size]);

  const compact = size < 100;
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: compact ? '0.2rem' : '1rem',
        background: 'white',
        borderRadius: '8px',
        width: '100%',
        boxSizing: 'border-box',
      }}
    >
      <canvas
        ref={canvasRef}
        width={size}
        height={size}
        style={{ display: 'block', margin: '0 auto' }}
      />
      <div
        style={{
          marginTop: compact ? '0.15rem' : '0.5rem',
          fontSize: compact ? '0.55rem' : '0.9rem',
          textAlign: 'center',
          color: '#666',
          width: '100%',
          lineHeight: 1.2,
        }}
      >
        Scan to join
      </div>
    </div>
  );
}

