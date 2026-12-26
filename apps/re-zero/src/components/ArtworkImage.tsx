import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import defaultCoverArt from '@/assets/default-cover.png';
import {
  getArtworkCandidates,
  isYoutubePlaceholderImage,
  type ArtworkSizeHint,
} from '@/lib/artwork';
import { useConnectionStore } from '@/store/useConnectionStore';

interface ArtworkImageProps {
  src: string | null | undefined;
  alt: string;
  className?: string;
  iconSize?: number;
  sizeHint?: ArtworkSizeHint;
  eager?: boolean;
  fallbackVideoId?: string | null;
  fallbackSrc?: string;
}

export const ArtworkImage: React.FC<ArtworkImageProps> = ({
  src,
  alt,
  className = '',
  iconSize,
  sizeHint,
  eager = false,
  fallbackVideoId = null,
  fallbackSrc,
}) => {
  const bridgeUrl = useConnectionStore((s) => s.preferences.bridgeUrl);
  const bridgeToken = useConnectionStore((s) => s.preferences.bridgeToken);
  const effectiveSizeHint: ArtworkSizeHint =
    sizeHint ?? (iconSize !== undefined && iconSize <= 22 ? 'thumb' : iconSize !== undefined && iconSize <= 32 ? 'card' : 'hero');

  const candidates = useMemo(
    () => getArtworkCandidates(src, bridgeUrl, bridgeToken, fallbackVideoId, effectiveSizeHint),
    [src, bridgeUrl, bridgeToken, fallbackVideoId, effectiveSizeHint],
  );

  const candidateKey = candidates.map((c) => c.url).join('|');

  const [prevKey, setPrevKey] = useState(candidateKey);
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [detectedLetterbox, setDetectedLetterbox] = useState(false);

  // Synchronous render-phase reset prevents useEffect race conditions with cached images
  if (prevKey !== candidateKey) {
    setPrevKey(candidateKey);
    setCandidateIndex(0);
    setLoaded(false);
    setDetectedLetterbox(false);
  }

  const imgRef = useRef<HTMLImageElement | null>(null);
  const activeCandidate = candidates[candidateIndex];

  const advanceCandidate = () => {
    setCandidateIndex((idx) => idx + 1);
    setLoaded(false);
    setDetectedLetterbox(false);
  };

  const handleImageSettled = (img: HTMLImageElement, candidateUrl: string) => {
    const isYtImg =
      candidateUrl.includes('ytimg.com') || candidateUrl.includes('img.youtube.com');
    if (
      img.naturalWidth === 0 ||
      (isYtImg && isYoutubePlaceholderImage(img.naturalWidth, img.naturalHeight))
    ) {
      advanceCandidate();
      return;
    }
    if (
      isYtImg &&
      img.naturalHeight > 0 &&
      img.naturalWidth / img.naturalHeight < 1.5
    ) {
      setDetectedLetterbox(true);
    }
    setLoaded(true);
  };

  // Immediately inspect already-cached images on mount/switch so they never stick at opacity-0
  useLayoutEffect(() => {
    if (!activeCandidate) return;
    const img = imgRef.current;
    if (!img || !img.complete) return;
    handleImageSettled(img, activeCandidate.url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCandidate?.url, candidateKey]);

  if (!activeCandidate) {
    return (
      <div
        className={`relative overflow-hidden bg-[#1D1D22] ${className}`}
        aria-label={alt}
      >
        <img
          src={fallbackSrc || defaultCoverArt}
          alt={alt}
          draggable={false}
          className="h-full w-full object-cover"
        />
      </div>
    );
  }

  const shouldCropLetterbox = activeCandidate.cropLetterbox || detectedLetterbox;

  return (
    <div
      className={`relative overflow-hidden bg-[#F1F1F3] dark:bg-[#232327] ${className}`}
    >
      {!loaded && eager && (
        <div
          className="rz-skeleton pointer-events-none absolute inset-0"
          aria-hidden="true"
        />
      )}
      <img
        ref={imgRef}
        key={activeCandidate.url}
        src={activeCandidate.url}
        alt={alt}
        loading={eager ? 'eager' : 'lazy'}
        decoding="async"
        referrerPolicy="no-referrer"
        draggable={false}
        onLoad={(e) => handleImageSettled(e.currentTarget, activeCandidate.url)}
        onError={advanceCandidate}
        className={`h-full w-full object-cover transition-opacity duration-200 ${
          loaded ? 'opacity-100' : 'opacity-0'
        } ${shouldCropLetterbox ? 'scale-[1.35]' : ''}`}
      />
    </div>
  );
};
