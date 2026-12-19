import { motionLaneEnabled } from '../utils/motionLane';
import { dispatchPrivateAccountChanged } from './swrCache';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { OpenDesignLoadingMark } from '../components/ui/OpenDesignLoadingMark';
import { Button } from 'open-design-ui/button';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useToast } from '../hooks/useToast';
import { useI18n } from '../i18n/I18n';
import { isDesktopApp } from '../utils/platformHost';
import { isEmbeddedAuthEnabled } from '../utils/cloudRuntime';
import { EmbeddedLoginModal } from './EmbeddedLoginModal';
import { buildLoginUrl, probeHostedAccountAfterSignIn, syncHostedAccountAfterSignIn } from './AccountSettings';
import { clearAuthPendingDraft, saveAuthPendingDraft, type AuthPendingDraft } from './authRecoveryStore';
import { campaignPricingUrl, newCampaignEntryId, productCampaignSource, useBlackFridayActive } from './campaignAttribution';
import {
  entitlementAttributionFields,
  markExternalCheckoutPending,
  type EntitlementAttributionContext,
  type EntitlementHookId,
  type EntitlementModalMode,
} from './entitlementModalBus';
import { resolveTemplateAttribution, templateTrackingIds } from './entitlementAttribution';
import { PromoClip, usePromoPlayback } from './EntitlementPromoMedia';
import { createAuthPopupAttemptId, openAuthPopup } from './popupAuth';
import { trackMotion } from './tracking';
import { trackV2ElementClicked } from './trackingV2';
import { useV2RouteContext } from '../router/V2RouteContext';
import { normalizeHookId } from '../../../tracking/v2/contract.ts';
import './EntitlementPromoModal.css';

const MEDIA_BASE = '/editor-assets/epm-';
const mediaUrl = (name: string) => `${MEDIA_BASE}${name}`;
/** Show the starter trial credits banner for guest sign-in (without image-generation claims). */
const SHOW_STARTER_GIFT_BAR = true;

const LEFT_TILES = [
  { v: 'bar-chart-skyline.webm', c: 'Data motion' },
  { i: 'game-lanternfall-thumb.webp', c: 'Games' },
  { v: 'motion-hero.mp4', c: 'Promo film' },
  { v: 'remix-linear-loops.mp4', c: 'Viral remix' },
] as const;

const RIGHT_TILES = [
  { v: 'glide.webm', c: 'Brand film' },
  { i: 'graphic-1-thumb.webp', c: 'Product poster' },
  { v: 'gradients-haze.webm', c: 'Motion backdrop' },
  { v: 'jake-figma-draw.mp4', c: 'Product demo' },
  { i: 'game-style-voxel.webp', c: '3D style' },
] as const;

const OpenDesignLogo = () => (
  <svg width="24" height="24" viewBox="0 0 291 291" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M145.5 0C225.857 0 291 65.1426 291 145.5C291 225.857 225.857 291 145.5 291H19.3581C8.64385 291 0.000681982 282.358 0.000616442 271.644C0.000417939 239.193 1.50624e-09 174.523 0 145.5C0 65.1426 65.1426 5.2069e-06 145.5 0ZM145.501 29.1004C81.2147 29.1004 29.1004 81.2147 29.1004 145.501C29.1005 209.786 81.2147 261.9 145.501 261.9C209.786 261.9 261.9 209.786 261.9 145.501C261.9 81.2147 209.786 29.1004 145.501 29.1004Z"
      fill="currentColor"
    />
    <path
      d="M137.934 215.04L94.3119 100.247C92.9002 96.5317 96.5286 92.8895 100.219 94.3172L215.067 138.749C219.793 140.578 218.491 147.633 213.427 147.633H146.769V213.4C146.769 218.499 139.744 219.804 137.934 215.04Z"
      fill="currentColor"
    />
  </svg>
);

export interface EntitlementPromoModalProps {
  open: boolean;
  mode: EntitlementModalMode;
  hookId: EntitlementHookId;
  entryId?: string;
  attribution?: EntitlementAttributionContext;
  returnTo?: string;
  preferPopup?: boolean;
  draftPreserved?: boolean;
  pendingRedirectDraft?: Omit<AuthPendingDraft, 'returnTo' | 'idempotencyKey' | 'savedAt' | 'homeDraftSnapshot'>;
  onBeforeAuthRedirect?: () => void;
  onAuthSuccess?: () => void | Promise<void>;
  onCompleted?: () => void;
  onClose: () => void;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function EntitlementPromoModal(props: EntitlementPromoModalProps) {
  if (props.mode === 'guest' && isEmbeddedAuthEnabled() && !isDesktopApp()) return <EmbeddedLoginModal {...props} />;
  return <EntitlementMarketingModal {...props} />;
}

function EntitlementMarketingModal({
  open,
  mode,
  hookId,
  entryId: initialEntryId,
  attribution,
  returnTo,
  preferPopup = false,
  draftPreserved = false,
  pendingRedirectDraft,
  onBeforeAuthRedirect,
  onAuthSuccess,
  onCompleted,
  onClose,
}: EntitlementPromoModalProps) {
  const { t, locale } = useI18n();
  const routeCtx = useV2RouteContext({ page: 'studio' });
  const toast = useToast();
  const blackFridayActive = useBlackFridayActive();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mountedRef = useRef(true);
  const signInCommittedRef = useRef(false);
  const activeAttemptIdRef = useRef<string | null>(null);
  const activePopupAbortRef = useRef<AbortController | null>(null);
  const [fallbackEntryId, setFallbackEntryId] = useState(() => initialEntryId ?? newCampaignEntryId());
  const entryId = initialEntryId ?? fallbackEntryId;
  const mountedKeyRef = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setRedirecting(false);
        setBusy(false);
      }
    };
    window.addEventListener('pageshow', restore);
    return () => window.removeEventListener('pageshow', restore);
  }, []);
  const redirectForSignIn = (url: string) => {
    // Commit the existing shared loading surface before starting a document
    // navigation, including when the browser blocks an attempted popup.
    flushSync(() => setRedirecting(true));
    try {
      window.location.assign(url);
    } catch {
      setRedirecting(false);
      setBusy(false);
      toast.showToast(t('Sign-in failed. Please try again or choose another sign-in method.'), 'error');
    }
  };
  const playable = usePromoPlayback(dialogRef, open && !redirecting);
  const attrFields = entitlementAttributionFields(attribution);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeAttemptIdRef.current = null;
      activePopupAbortRef.current?.abort();
      activePopupAbortRef.current = null;
    };
  }, []);

  // Promote native <dialog> to the top layer before first paint so opening avoids a blank frame and double layout.
  useIsomorphicLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      mountedKeyRef.current = null;
      setBusy(false);
      setRedirecting(false);
      return;
    }
    const openKey = `${mode}:${hookId}`;
    let nextEntry = entryId;
    if (mountedKeyRef.current !== null && mountedKeyRef.current !== openKey) {
      nextEntry = initialEntryId ?? newCampaignEntryId();
      if (!initialEntryId && nextEntry !== fallbackEntryId) setFallbackEntryId(nextEntry);
    }
    if (mountedKeyRef.current === openKey) return;
    mountedKeyRef.current = openKey;
    void trackMotion('surface_view', {
      page_name: 'studio',
      area: 'entitlement_modal',
      element: 'modal',
      hook_id: hookId,
      entry_id: nextEntry,
      ...attrFields,
    });
  }, [open, mode, hookId, initialEntryId]);

  if (!open) return null;

  const isGuest = mode === 'guest';
  const renderClip = (
    file: string,
    priority: 'high' | 'auto' | 'low' = 'auto',
    slot = file,
    tier?: 'high' | 'auto' | 'low',
  ) => (
    <PromoClip
      src={mediaUrl(file)}
      slot={slot}
      playable={playable.has(slot)}
      staggerRank={playable.get(slot) ?? 0}
      priority={priority}
      tier={tier}
    />
  );

  const handleClose = (dismissMethod: 'close_button' | 'backdrop' | 'escape_key' = 'close_button') => {
    void trackMotion('ui_click', {
      page_name: 'studio',
      area: 'entitlement_modal',
      element: 'close_detail',
      hook_id: hookId,
      entry_id: entryId,
      ...attrFields,
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'dismiss',
        option_value: dismissMethod,
        hook_id: normalizeHookId(hookId),
        entry_id: entryId,
        ...templateTrackingIds(attribution),
      },
      { studio: attribution?.studioId ?? routeCtx.studio },
    );
    // If popup sign-in has already succeeded and is finishing its async replay, close
    // visually without firing onAuthCancel / cancelling the committed login.
    if (signInCommittedRef.current) {
      (onCompleted ?? onClose)();
      return;
    }
    activeAttemptIdRef.current = null;
    activePopupAbortRef.current?.abort();
    activePopupAbortRef.current = null;
    onClose();
  };

  const handlePrimaryCta = () => {
    if (busy) return;
    setBusy(true);
    void trackMotion('ui_click', {
      page_name: 'studio',
      area: 'entitlement_modal',
      element: isGuest ? 'sign_in' : 'view_plans',
      hook_id: hookId,
      entry_id: entryId,
      ...attrFields,
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: isGuest ? 'sign_in' : 'upgrade',
        hook_id: normalizeHookId(hookId),
        entry_id: entryId,
        ...templateTrackingIds(attribution),
      },
      { studio: attribution?.studioId ?? routeCtx.studio },
    );
    if (isGuest) {
      const fullPageUrl = buildLoginUrl(returnTo, { hookId, entryId });
      if (preferPopup && !isDesktopApp()) {
        const attemptId = createAuthPopupAttemptId();
        activePopupAbortRef.current?.abort();
        const controller = new AbortController();
        activePopupAbortRef.current = controller;
        activeAttemptIdRef.current = attemptId;
        let sessionAnnounced = false;
        let sessionVerified = false;
        let disconnected = false;
        let sessionProbe: Promise<boolean> | undefined;
        const announceSession = () => {
          if (sessionAnnounced) return;
          sessionAnnounced = true;
          clearAuthPendingDraft();
          // The lane callback already published the cross-tab result, including same-account retries.
          dispatchPrivateAccountChanged(false, motionLaneEnabled());
        };
        const popupUrl = buildLoginUrl(returnTo, { hookId, entryId, popup: true, popupAttemptId: attemptId });
        void openAuthPopup(popupUrl, {
          attemptId,
          signal: controller.signal,
          verifySessionOnClose: () => {
            const probe = (async () => {
              const ok = Boolean(await probeHostedAccountAfterSignIn());
              sessionVerified ||= ok;
              // A superseded probe can commit the live account in the shared
              // cache. Announce it without replaying the cancelled intent.
              if (ok && (!mountedRef.current || activeAttemptIdRef.current !== attemptId)) announceSession();
              return ok;
            })();
            sessionProbe = probe;
            return probe.finally(() => {
              if (sessionProbe === probe) sessionProbe = undefined;
            });
          },
          onPopupDisconnected: () => {
            disconnected = true;
            if (mountedRef.current && activeAttemptIdRef.current === attemptId && !signInCommittedRef.current) {
              setBusy(false);
            }
          },
        }).then(async (outcome) => {
          if (activePopupAbortRef.current === controller) activePopupAbortRef.current = null;
          if (outcome.kind === 'blocked') {
            if (!mountedRef.current || activeAttemptIdRef.current !== attemptId) return;
            activeAttemptIdRef.current = null;
            // Persist fallback drafts only immediately before a full-page redirect.
            if (pendingRedirectDraft) {
              saveAuthPendingDraft({
                ...pendingRedirectDraft,
                returnTo,
                autoResume: true,
              });
            }
            onBeforeAuthRedirect?.();
            redirectForSignIn(fullPageUrl);
            return;
          }
          if (outcome.kind === 'success') {
            const ownsIntent = mountedRef.current && activeAttemptIdRef.current === attemptId;
            if (ownsIntent) {
              signInCommittedRef.current = true;
              setBusy(true);
            }
            // A correlated callback can race the close probe. Join it rather
            // than competing to synchronize the shared account summary.
            const probed = sessionProbe ? await sessionProbe.catch(() => false) : false;
            const account = outcome.verifiedViaSession || probed || sessionVerified || Boolean(await syncHostedAccountAfterSignIn());
            if (!account) {
              if (mountedRef.current && activeAttemptIdRef.current === attemptId) {
                signInCommittedRef.current = false;
                activeAttemptIdRef.current = null;
                setBusy(false);
                toast.showToast(t('Sign-in failed. Please try again or choose another sign-in method.'), 'error');
              }
              return;
            }
            // Notify the shell before replay so account-scoped consumers advance first.
            announceSession();
            if (ownsIntent) {
              try {
                await onAuthSuccess?.();
              } catch {
                // Resume callbacks surface their own user feedback; still finish closing the modal.
              }
            }
            if (!mountedRef.current || activeAttemptIdRef.current !== attemptId) return;
            activeAttemptIdRef.current = null;
            setBusy(false);
            (onCompleted ?? onClose)();
            return;
          }
          if (!mountedRef.current || activeAttemptIdRef.current !== attemptId) return;
          activeAttemptIdRef.current = null;
          setBusy(false);
          // A disconnected popup may have been manually closed, not failed.
          if (outcome.kind === 'error' || (outcome.kind === 'timeout' && !disconnected)) {
            toast.showToast(t('Sign-in failed. Please try again or choose another sign-in method.'), 'error');
          }
        });
        return;
      }
      if (pendingRedirectDraft) {
        saveAuthPendingDraft({
          ...pendingRedirectDraft,
          returnTo,
          autoResume: true,
        });
      }
      onBeforeAuthRedirect?.();
      redirectForSignIn(fullPageUrl);
      return;
    }
    markExternalCheckoutPending(hookId, entryId, attribution);
    const pricingUrl = campaignPricingUrl(locale, productCampaignSource('header_pricing'), entryId, {
      ...resolveTemplateAttribution(attribution),
      studioId: attribution?.studioId,
      modality: attribution?.modality,
      hookId,
      persistAuthContext: true,
    });
    const page = window.open(pricingUrl, '_blank');
    if (page) page.opener = null;
    setBusy(false);
    onClose();
  };

  const renderSide = (list: ReadonlyArray<{ v?: string; i?: string; c: string }>, side: 'left' | 'right') => (
    <div className={`om-epm-side ${side === 'right' ? 'is-right' : ''}`} aria-hidden="true">
      <div className="om-epm-track">
        {[...list, ...list].map((item, idx) => (
          <div className="om-epm-tile" key={`${side}-${idx}`}>
            {item.v ? (
              renderClip(item.v, 'low', `${side}-${idx}`, 'low')
            ) : (
              <img src={mediaUrl(item.i!)} alt="" loading="lazy" fetchPriority="low" decoding="async" />
            )}
            <span className="om-epm-chip">{t(item.c)}</span>
          </div>
        ))}
      </div>
    </div>
  );

  return (
    <>
    <StudioToastViewport toasts={toast.toasts} dismissToast={toast.dismissToast} />
    <dialog
      ref={dialogRef}
      className="om-epm-dialog"
      onCancel={e => {
        e.preventDefault();
        if (redirecting) {
          // Escape may cancel a pending browser navigation. Keep the saved
          // draft in case the document still reaches the login page.
          setRedirecting(false);
          setBusy(false);
        } else handleClose('escape_key');
      }}
    >
      {redirecting ? (
        <div className="motion-loading" data-full-page role="status">
          <OpenDesignLoadingMark height={32} className="motion-loading-mark" />
          <span className="motion-loading-label">{t('Connecting…')}</span>
        </div>
      ) : <div className="om-epm-mask" onClick={e => { if (e.target === e.currentTarget) handleClose('backdrop'); }}>
        <div className="om-epm-modal" role="dialog" aria-modal="true" aria-labelledby="om-epm-title">
          {renderSide(LEFT_TILES, 'left')}
          <div className="om-epm-main">
            <Button variant="plain" type="button" className="om-epm-close" onClick={() => handleClose('close_button')} aria-label={t('Close')}>×</Button>

                <div className="om-epm-hero">
                  <div className="om-epm-mark"><OpenDesignLogo /><span>OpenDesign</span></div>
                  <h1 className="om-epm-h1" id="om-epm-title">
                    {isGuest ? (
                      <>{t('Sign in to continue')} <span className="om-epm-pl">{t('creating')}</span></>
                    ) : (
                      <>{t('Upgrade to OpenDesign')} <span className="om-epm-pl">Plus</span></>
                    )}
                  </h1>

                  {isGuest ? (
                    SHOW_STARTER_GIFT_BAR ? (
                      <div className="om-epm-giftbar">
                        <div className="om-epm-gm">
                          <b>{t('Sign in for starter trial credits')}</b>
                          <span>{t(draftPreserved ? 'Your prompt is saved automatically. Sign in to continue.' : 'Create your first game, website, or motion video in one prompt')}</span>
                        </div>
                        <div className="om-epm-fan">
                          <img src={mediaUrl('graphic-1-thumb.webp')} width={58} height={72} fetchPriority="high" decoding="async" alt="" />
                          <img src={mediaUrl('card-media.webp')} width={58} height={72} fetchPriority="high" decoding="async" alt="" />
                          <img src={mediaUrl('strip-image-thumb.webp')} width={58} height={72} fetchPriority="high" decoding="async" alt="" />
                        </div>
                      </div>
                    ) : null
                  ) : blackFridayActive ? (
                    <div className="om-epm-price"><b>$14</b> {t('/mo · annual promo')}</div>
                  ) : null}

                  <Button variant="plain" type="button" className="om-epm-cta" disabled={busy} onClick={() => handlePrimaryCta()}>
                    {busy ? t('Connecting…') : isGuest ? t('Sign in now') : t('Upgrade now')}
                  </Button>
                </div>

                <div className="om-epm-grid">
                  <div className="om-epm-card">
                    <div className="om-epm-vis">{renderClip('hadal-play.mp4', 'high', 'hadal-play.mp4', 'high')}</div>
                    <h4>{t('Playable games')}</h4>
                    <p>{t('One prompt, playable on mobile')}</p>
                  </div>
                  <div className="om-epm-card">
                    <div className="om-epm-vis"><img className="om-epm-kb" src={mediaUrl('card-media.webp')} fetchPriority="high" decoding="async" alt="" /></div>
                    <h4>{t('Images, video & audio')}</h4>
                    <p>{t('Covers, characters, promos & music')}</p>
                  </div>
                  <div className="om-epm-card">
                    <div className="om-epm-vis">{renderClip('top1-figma.mp4', 'auto', 'top1-figma.mp4', 'high')}</div>
                    <h4>{t('Remix viral videos')}</h4>
                    <p>{t('Paste a link to recreate & export MP4')}</p>
                  </div>
                  <div className="om-epm-card">
                    <div className="om-epm-vis is-crop">{renderClip('happy-faces-landing-page.webm', 'auto', 'happy-faces-landing-page.webm', 'high')}</div>
                    <h4>{t('Prototypes & websites')}</h4>
                    <p>{t('Build and share with one click')}</p>
                  </div>

                  <div className="om-epm-models">
                    <div className="om-epm-strip">
                      <div className="om-epm-strip-cell">
                        <div className="om-epm-code">{`// Claude Opus 5.5\nconst game = new Game({\n  title: 'Abyss Run',\n  player: Submarine(),\n});\ngame.start();`}</div>
                        <span>{t('Code')}</span>
                      </div>
                      <div className="om-epm-strip-cell">
                        <img className="om-epm-kb" src={mediaUrl('strip-image-thumb.webp')} decoding="async" alt="" />
                        <span>{t('Image')}</span>
                      </div>
                      <div className="om-epm-strip-cell">
                        {renderClip('spotify-next-level.mp4', 'auto', 'spotify-next-level.mp4', 'high')}
                        <span>{t('Video')}</span>
                      </div>
                      <div className="om-epm-strip-cell om-epm-strip-audio">
                        <div className="om-epm-wave">
                          {Array.from({ length: 14 }, (_, i) => (
                            <i key={i} style={{ animationDelay: `${(i % 7) * -0.14}s` }} />
                          ))}
                        </div>
                        <span>{t('Audio')}</span>
                      </div>
                    </div>
                    <div className="om-epm-mlist">
                      <h4><em>46</em> {t('top AI models')}</h4>
                      <div className="om-epm-mrow"><span>{t('Flagship')}</span><div>Claude Fable 5.2, GPT-6.2 Astra</div><span className="om-epm-st is-pro">Pro</span></div>
                      <div className="om-epm-mrow"><span>{t('Chat & Code')}</span><div>{t('Claude Opus 5.5 & 29 more')}</div><span className="om-epm-st is-plus">Plus</span></div>
                      <div className="om-epm-mrow"><span>{t('Image')}</span><div>{t('Seedream 5.5, GPT Image 2.6 & 6 more')}</div><span className="om-epm-st is-plus">Plus</span></div>
                      <div className="om-epm-mrow"><span>{t('Video')}</span><div>{t('SeeDance 2.5, Wan 2.7 & 3 more')}</div><span className="om-epm-st is-plus">Plus</span></div>
                      <div className="om-epm-mrow"><span>{t('Audio & Music')}</span><div>{t('ElevenLabs V3, Music V2 & 3 more')}</div><span className="om-epm-st is-plus">Plus</span></div>
                    </div>
                  </div>

                  <div className="om-epm-card is-res">
                    <div className="om-epm-vis">{renderClip('themes-animated-gallery.webm', 'auto', 'themes-animated-gallery.webm', 'auto')}</div>
                    <h4><span className="om-epm-num">291</span> {t('Motion templates')}</h4>
                    <p>{t('Ready to edit & export')}</p>
                  </div>
                  <div className="om-epm-card is-res">
                    <div className="om-epm-vis">{renderClip('blurry-text-spin.webm', 'auto', 'blurry-text-spin.webm', 'auto')}</div>
                    <h4><span className="om-epm-num">104</span> {t('Skills')}</h4>
                    <p>{t('Guided Agent workflows')}</p>
                  </div>
                  <div className="om-epm-card is-res">
                    <div className="om-epm-vis">{renderClip('animated-ui-kit.webm', 'auto', 'animated-ui-kit.webm', 'auto')}</div>
                    <h4><span className="om-epm-num">890+</span> {t('Creative assets')}</h4>
                    <p>{t('Motion components & clips')}</p>
                  </div>
                  <div className="om-epm-card is-res">
                    <div className="om-epm-vis">{renderClip('type-trail.webm', 'auto', 'type-trail.webm', 'auto')}</div>
                    <h4><span className="om-epm-num">100+</span> {t('Brand Kit')}</h4>
                    <p>{t('Colors, typography & logos')}</p>
                  </div>
                </div>
              </div>
              {renderSide(RIGHT_TILES, 'right')}
        </div>
      </div>}
    </dialog>
    </>
  );
}
