import { memo, useEffect, useState } from 'react';
import type { DharmaVariant } from '../../lib/theme';

export interface DharmaLotusBuddhaBackdropProps {
  /** Which independent Buddhist aesthetic theme is active: Scheme A (dunhuang) or Scheme B (song_zen) */
  variant?: DharmaVariant;
  /** Slightly lifts presence on empty new-session welcome hero; recedes gently during dense conversation threads */
  emphasized?: boolean;
}

const BUDDHA_ASSETS: Record<
  DharmaVariant,
  { src: string; width: number; height: number; showMandalaRing: boolean }
> = {
  dunhuang: {
    src: '/dharma/buddha-lotus.v1.webp',
    width: 498,
    height: 880,
    showMandalaRing: true,
  },
  song_zen: {
    src: '/dharma/song-zen-buddha.v1.webp',
    width: 714,
    height: 880,
    showMandalaRing: false,
  },
};

function CornerBracketSvg({ variant }: { variant: DharmaVariant }) {
  if (variant === 'song_zen') {
    return (
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
        <path d="M1 12V1H12" />
        <circle cx="5.5" cy="5.5" r="1.15" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.35" aria-hidden="true">
      <path d="M1 14V1H14M5 14V5H14M9 9H13" />
    </svg>
  );
}

/**
 * Integrated architectural sutra mounting frame + translucent Seated Buddha on Lotus Throne backdrop.
 * Supports two independent artistic schools:
 * - Scheme A (`dunhuang`): Tang/Song Dunhuang Baimiao & Jinni gold-line Buddha + double sutra border & fretwork corners
 * - Scheme B (`song_zen`): Southern Song Jianbi ink-and-wash Buddha with Enso moon halo + minimalist bamboo-tick corners
 */
export const DharmaLotusBuddhaBackdrop = memo(function DharmaLotusBuddhaBackdrop({
  variant = 'dunhuang',
  emphasized = false,
}: DharmaLotusBuddhaBackdropProps) {
  const asset = BUDDHA_ASSETS[variant];
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  useEffect(() => {
    setFailedSrc(null);
  }, [asset.src]);
  const imgFailed = failedSrc === asset.src;

  return (
    <div
      className={`dharma-buddha-backdrop is-variant-${variant} ${emphasized ? 'is-emphasized' : ''}`}
      aria-hidden="true"
      data-testid="dharma-buddha-backdrop"
      data-dharma-variant={variant}
    >
      {/* Inner Sutra Mounting Border & 4-Corner Classical Joinery Brackets */}
      <div className="dharma-sutra-inner-frame" />
      <span className="dharma-corner-orn tl">
        <CornerBracketSvg variant={variant} />
      </span>
      <span className="dharma-corner-orn tr">
        <CornerBracketSvg variant={variant} />
      </span>
      <span className="dharma-corner-orn bl">
        <CornerBracketSvg variant={variant} />
      </span>
      <span className="dharma-corner-orn br">
        <CornerBracketSvg variant={variant} />
      </span>

      {/* Ambient Aureole Glow + Optional Dunhuang Mandala Halo Ring */}
      <div className="dharma-buddha-aureole" />
      {asset.showMandalaRing && <div className="dharma-buddha-mandala-ring" />}

      {/* Translucent Paper-Blended Seated Buddha Illustration */}
      {!imgFailed && (
        <img
          className="dharma-buddha-img"
          src={asset.src}
          alt=""
          width={asset.width}
          height={asset.height}
          decoding="async"
          draggable={false}
          onLoad={() => setFailedSrc(null)}
          onError={() => setFailedSrc(asset.src)}
        />
      )}
    </div>
  );
});
