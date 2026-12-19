import { useEffect, useRef, type RefObject } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type { AssetReference } from '../../../shared/asset-library';
import type { ScenarioId } from '../../../shared/scenarios';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { reportAdsClick, reportAdsRecreateModalShown } from './adsTracking';
import type { CuratedAdTemplate } from './curatedAdTemplates';

const RATIO_META: Record<string, { css: string; zh: string; en: string }> = {
  '3:4': { css: '3 / 4', zh: '3:4 竖版主图', en: '3:4 Portrait' },
  '9:16': { css: '9 / 16', zh: '9:16 竖屏短视频', en: '9:16 Vertical' },
  '1:1': { css: '1 / 1', zh: '1:1 社媒方图', en: '1:1 Square' },
  '16:9': { css: '16 / 9', zh: '16:9 详情页 / 横屏', en: '16:9 Widescreen' },
};

const KIT_CARRIERS = [
  { icon: 'image-2-line', zh: '商品主图', en: 'Product stills' },
  { icon: 'layout-2-line', zh: '独立站详情页', en: 'Landing page' },
  { icon: 'play-circle-line', zh: '带货短视频', en: 'Promo shorts' },
  { icon: 'share-forward-line', zh: '社媒发布帖', en: 'Social posts' },
] as const;

export type RecreateSinglePayload = {
  template: CuratedAdTemplate;
  brand: string;
  sellingPoint: string;
  priceTag: string;
  aspect: string;
  customProductPreview?: string | null;
  uploadedReference?: { reference: AssetReference; name: string } | null;
};

export type AdsTemplateDraft = {
  templateId: string;
  brand: string;
  sellingPoint: string;
  priceTag: string;
  selectedSpecId: string;
  sizePack: 'single' | 'multi-channel';
  uploadedReference: { reference: AssetReference; name: string } | null;
};

/**
 * Lightweight visual style reference preview modal.
 * Avoids duplicating the studio's product brief form — clicking the single CTA
 * carries only this visual style direction into Step 1 (放商品) without overwriting product fields.
 */
export function AdsTemplateRecreateDialog({
  draft,
  template,
  initialAspect,
  onClose,
  onUpgradeToKit,
}: {
  template: CuratedAdTemplate;
  initialAspect?: string;
  draft?: RefObject<AdsTemplateDraft | null>;
  onClose: () => void;
  onCreateSingle?: (payload: RecreateSinglePayload) => void;
  onUpgradeToKit: (scenarioId: ScenarioId, payload: RecreateSinglePayload) => void;
  onOpenSkill?: (skillId: string) => void;
}) {
  const { t, locale } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');
  const shownTemplateRef = useRef<string | null>(null);

  useEffect(() => {
    if (shownTemplateRef.current === template.id) return;
    shownTemplateRef.current = template.id;
    reportAdsRecreateModalShown(template.id);
  }, [template.id]);

  const aspect = initialAspect ?? template.aspect ?? '3:4';
  const ratioInfo = RATIO_META[aspect] ?? RATIO_META['3:4'];
  const targetScenarioId: ScenarioId = template.scenarioId ?? 'black-friday';
  const styleOnlyPayload: RecreateSinglePayload = {
    template,
    brand: '',
    sellingPoint: '',
    priceTag: '',
    aspect,
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop forceRender className="hf-overlay-backdrop om-ads-recreate-backdrop" />
        <Dialog.Popup
          className="om-ads-recreate-dialog om-ads-recreate-dialog--style-preview"
          aria-label={isZh ? `视觉风格参考：${template.titleZh}` : `Style reference: ${template.titleEn}`}
        >
          {/* Left: Pure Unobstructed Artwork Preview */}
          <div className="om-ads-recreate-stage">
            <div className="om-ads-recreate-stage-canvas">
              <div
                className="om-ads-recreate-frame"
                data-ratio={aspect}
                style={{ aspectRatio: ratioInfo.css }}
              >
                <img src={template.poster} alt={isZh ? template.titleZh : template.titleEn} />
              </div>
            </div>
          </div>

          {/* Right: Concise Style Direction Summary + Single Kit CTA */}
          <div className="om-ads-recreate-panel om-ads-style-preview-panel">
            <header className="om-ads-recreate-head">
              <div className="om-ads-style-preview-head-copy">
                <span className="om-ads-style-preview-eyebrow">
                  {t('Style reference')}
                </span>
                <h2 className="om-ads-recreate-title">
                  {isZh ? template.titleZh : template.titleEn}
                </h2>
              </div>
              <IconButton
                aria-label={t('Close')}
                icon={<RemixIcon name="close-line" size={18} />}
                onClick={onClose}
              />
            </header>

            <div className="om-ads-style-preview-body">
              <div className="om-ads-style-preview-tags">
                <span className="om-ads-tpl-format" data-wide={aspect === '16:9' || undefined}>
                  {t(ratioInfo.en)}
                </span>
                <span className="om-ads-style-preview-brand-tag">{template.brand}</span>
              </div>

              {(isZh ? template.subZh : template.subEn) && (
                <p className="om-ads-style-preview-desc">
                  {isZh ? template.subZh : template.subEn}
                </p>
              )}

              {template.whyConvertsZh && (
                <p className="om-ads-recreate-note">
                  {isZh ? template.whyConvertsZh : template.whyConvertsEn}
                </p>
              )}

              <div className="om-ads-style-preview-kit-box">
                <span className="om-ads-style-preview-kit-label">
                  {t('Full campaign kit in this style')}
                </span>
                <div className="om-ads-style-preview-carriers">
                  {KIT_CARRIERS.map(item => (
                    <span key={item.en} className="om-ads-style-preview-carrier">
                      <RemixIcon name={item.icon} size={13} />
                      <span>{t(item.en)}</span>
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="om-ads-recreate-actions">
              <Button
                type="button"
                size="lg"
                variant="primary"
                className="om-ads-recreate-primary"
                onClick={() => {
                  reportAdsClick('ads_recreate', 'open_studio', {
                    templateId: template.id,
                    sceneId: targetScenarioId,
                  });
                  if (draft) draft.current = null;
                  onUpgradeToKit(targetScenarioId, styleOnlyPayload);
                }}
              >
                <span>{t('Start full kit with this style')}</span>
                <RemixIcon name="arrow-right-line" size={15} />
              </Button>
              <p className="om-ads-style-preview-hint">
                {t('Only carries this visual direction — paste your product link or photo next.')}
              </p>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
