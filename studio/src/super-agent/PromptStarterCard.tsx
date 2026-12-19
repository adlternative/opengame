import { Tooltip } from '@base-ui/react/tooltip';
import { Button } from 'open-design-ui/button';
import { useId, useState, type ReactNode } from 'react';
import { POPUP_LAYER } from '../components/ui/floatingSurface';
import { AssetHoverVideo } from '../motion/AssetHoverVideo';
import type { StudioPromptStarter } from './studioPromptStarters';

export function PromptStarterCard({
  coverUrl, title, preview, children, ...props
}: {
  coverUrl: string;
  title: string;
  preview?: StudioPromptStarter['preview'];
  'data-active'?: 'true';
  onClick: () => void;
  children: ReactNode;
}) {
  const previewId = useId();
  const [open, setOpen] = useState(false);
  const card = (
    <Button type="button" variant="plain" className="om-sa-prompt-starter-card" title={preview ? undefined : title} {...props}>
      <img className="om-sa-prompt-starter-thumb" src={coverUrl} alt="" width={28} height={28} decoding="async" />
      {children}
    </Button>
  );
  if (!preview) return card;
  return (
    <Tooltip.Root disableHoverablePopup open={open} onOpenChange={setOpen}>
      <Tooltip.Trigger render={card} delay={160} aria-describedby={open ? previewId : undefined} />
      <Tooltip.Portal>
        <Tooltip.Positioner side="bottom" sideOffset={6} collisionPadding={8} className={`${POPUP_LAYER} pointer-events-none`}>
          <Tooltip.Popup id={previewId} role="tooltip" className="om-sa-prompt-preview" data-aspect={preview.aspect} aria-label={title}>
            <PromptPreviewMedia preview={preview} coverUrl={coverUrl} />
            <div aria-hidden="true">{children}</div>
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function PromptPreviewMedia({ preview, coverUrl }: {
  preview: NonNullable<StudioPromptStarter['preview']>;
  coverUrl: string;
}) {
  const { poster, video } = preview;
  const still = <img src={poster ?? coverUrl} alt="" />;
  if (!video || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return still;
  return (
    <>
      {poster && still}
      <AssetHoverVideo src={video} fallback={poster ? undefined : still} />
    </>
  );
}
