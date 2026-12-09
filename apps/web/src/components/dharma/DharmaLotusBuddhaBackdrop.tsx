import { memo } from 'react';

export interface DharmaLotusBuddhaBackdropProps {
  /** Slightly lifts presence on empty new-session welcome hero; recedes gently during dense conversation threads */
  emphasized?: boolean;
}

/**
 * Museum-grade Tang/Song Dunhuang Baimiao & Jinni (盛唐敦煌白描泥金) seated Shakyamuni Buddha
 * on a three-tier Sumeru lotus pedestal.
 * Strictly non-interactive ambient artwork scoped to Default Classic Light Mode (`梵境禅光`).
 */
export const DharmaLotusBuddhaBackdrop = memo(function DharmaLotusBuddhaBackdrop({
  emphasized = false,
}: DharmaLotusBuddhaBackdropProps) {
  return (
    <div
      className={`dharma-buddha-backdrop ${emphasized ? 'is-emphasized' : ''}`}
      aria-hidden="true"
      data-testid="dharma-buddha-backdrop"
    >
      <div className="dharma-buddha-aureole" />
      <img
        className="dharma-buddha-img"
        src="/dharma/buddha-lotus.v1.webp"
        alt=""
        width={498}
        height={880}
        decoding="async"
        draggable={false}
      />
    </div>
  );
});
