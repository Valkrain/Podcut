import React, { useEffect, useState } from 'react';
import { Radio, Rss } from 'lucide-react';
import { useShowArtwork } from '../utils/showArtwork';

interface ShowArtworkThumbProps {
  showName?: string | null;
  explicitUrl?: string | null;
  size?: 'sm' | 'md' | 'lg';
  fallbackKind?: 'radio' | 'rss';
  className?: string;
}

const SIZE_CLASSES: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'w-9 h-9 rounded-lg',
  md: 'w-11 h-11 rounded-lg',
  lg: 'w-14 h-14 rounded-xl',
};

const ICON_CLASSES: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'w-4 h-4',
  md: 'w-5 h-5',
  lg: 'w-6 h-6',
};

export const ShowArtworkThumb: React.FC<ShowArtworkThumbProps> = ({
  showName,
  explicitUrl,
  size = 'md',
  fallbackKind = 'radio',
  className = '',
}) => {
  const resolvedUrl = useShowArtwork(showName, explicitUrl);
  const [imgFailed, setImgFailed] = useState<boolean>(false);

  useEffect(() => {
    setImgFailed(false);
  }, [resolvedUrl]);

  const showImg = Boolean(resolvedUrl && !imgFailed);
  const label = showName?.trim() ? `${showName.trim()} cover art` : 'Podcast cover art';

  return (
    <div
      className={`${SIZE_CLASSES[size]} bg-[#230e40] border border-[#6b35b3]/80 overflow-hidden shrink-0 flex items-center justify-center shadow-inner ${className}`}
      title={showName?.trim() || undefined}
    >
      {showImg ? (
        <img
          src={resolvedUrl}
          alt={label}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="w-full h-full object-cover"
        />
      ) : fallbackKind === 'rss' ? (
        <Rss className={`${ICON_CLASSES[size]} text-amber-400/80`} />
      ) : (
        <Radio className={`${ICON_CLASSES[size]} text-amber-400/75`} />
      )}
    </div>
  );
};
