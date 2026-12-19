import { useToast } from '../hooks/useToast';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Tooltip } from '../components/ui/Tooltip';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { createFeedbackContext, reportFeedback, submitFeedback, type FeedbackSubmissionPayload } from './feedbackClient';
import { getFeedbackCopy, type FeedbackSourceId } from './feedbackCopy';
import styles from './FeedbackPopover.module.css';

const MAX_MESSAGE_LENGTH = 1000;

export interface FeedbackPopoverProps {
  /** Tooltip placement for top-bar vs. bottom-docked triggers. */
  tooltipSide?: 'top' | 'bottom';
  /** Visual density: labeled pill for top bars, compact icon for tight sidebars. */
  triggerVariant?: 'pill' | 'icon';
}

export function FeedbackPopover({
  tooltipSide = 'bottom',
  triggerVariant = 'pill',
}: FeedbackPopoverProps) {
  const { locale } = useI18n();
  const copy = getFeedbackCopy(locale);
  const pending = useRef<FeedbackSubmissionPayload | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const [verify, setVerify] = useState(false);
  useEffect(() => () => inFlight.current?.abort(), []);

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'form' | 'submitted'>('form');
  const [message, setMessage] = useState('');
  const [source, setSource] = useState<FeedbackSourceId | null>(null);
  const [sourceOther, setSourceOther] = useState('');
  const [contact, setContact] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const toast = useToast();

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const titleId = useId();
  const messageId = useId();
  const contactId = useId();

  const trimmedMessage = message.trim();
  const canSubmit = trimmedMessage.length > 0 && !submitting;

  const resetForm = () => {
    setView('form');
    setMessage('');
    setSource(null);
    setSourceOther('');
    setContact('');
    pending.current = null;
    setSubmitting(false);
  };

  const closeDialog = () => {
    inFlight.current?.abort();
    setVerify(false);
    setOpen(false);
    if (view === 'submitted') {
      resetForm();
    }
  };

  useEffect(() => {
    if (!open || view !== 'form') return;
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, view]);

  const openDialog = () => {
    setOpen(true);
    reportFeedback('open', triggerVariant);
  };

  const submit = async () => {
    if (!canSubmit || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setSubmitting(true);
    try {
      const draft = {
        message: trimmedMessage,
        source,
        sourceDetail: source === 'other' ? sourceOther.trim() || null : null,
        contact: contact.trim() || null,
      };
      // A lost response must be safe to retry. Freeze the full request, including
      // its original page and analytics context, until the user edits the draft.
      let payload = pending.current;
      if (!payload || payload.message !== draft.message || payload.source !== draft.source ||
          payload.sourceDetail !== draft.sourceDetail || payload.contact !== draft.contact) {
        payload = { ...draft, requestId: crypto.randomUUID(), context: createFeedbackContext(locale) };
        pending.current = payload;
      }
      const result = await submitFeedback(payload, verify, controller.signal);
      if (controller.signal.aborted) return;
      if (result === 'account' || result === 'mismatch') {
        setVerify(result === 'mismatch');
        toast.showToast(result === 'account' ? copy.signInAgain : copy.verifyAccount, 'error', 'feedback');
        reportFeedback('error', triggerVariant);
        return;
      }
      if (result === 'verify') {
        setVerify(true);
        return;
      }
      setVerify(false);
      reportFeedback('success', triggerVariant);
      setView('submitted');
    } catch {
      if (controller.signal.aborted) return;
      setVerify(false);
      toast.showToast(copy.errorFallback, 'error', 'feedback');
      reportFeedback('error', triggerVariant);
    } finally {
      inFlight.current = null;
      setSubmitting(false);
    }
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit) {
      event.preventDefault();
      void submit();
    }
  };

  const modal = open ? (
    <Dialog.Root open onOpenChange={next => { if (!next) closeDialog(); }}>
      <Dialog.Portal>
        <Dialog.Viewport className={styles.backdrop} data-motion-ui="" data-motion-studio="">
          <Dialog.Popup
            data-feedback-modal
            initialFocus={textareaRef}
            className={styles.dialog}
            aria-modal="true"
            aria-labelledby={titleId}
          >
            {view === 'form' ? (
              <>
                <div className={styles.header}>
                  <h2 id={titleId} className={styles.title}>{copy.title}</h2>
                  <IconButton
                    variant="ghost"
                    type="button"
                    className="motion-icon-button"
                    aria-label={copy.closeLabel}
                    onClick={closeDialog}
                    icon={<RemixIcon name="close-line" size={16} />}
                  />
                </div>

                <form className={styles.form} id={`${titleId}-form`} onSubmit={handleFormSubmit} noValidate>
                  <div className={styles.field}>
                    <div className={styles.labelRow}>
                      <label className={styles.label} htmlFor={messageId}>
                        {copy.messageLabel}
                        <span className={styles.required} aria-hidden="true">*</span>
                      </label>
                      {message.length > 0 && (
                        <span className={styles.counter}>
                          {message.length}/{MAX_MESSAGE_LENGTH}
                        </span>
                      )}
                    </div>
                    <textarea
                      disabled={submitting}
                      ref={textareaRef}
                      id={messageId}
                      className={styles.textarea}
                      value={message}
                      maxLength={MAX_MESSAGE_LENGTH}
                      required
                      placeholder={copy.messagePlaceholder}
                      onChange={event => {
                        setMessage(event.target.value);
                      }}
                      onKeyDown={handleTextareaKeyDown}
                    />
                  </div>

                  <div className={styles.field}>
                    <div className={styles.labelRow}>
                      <span className={styles.label}>{copy.sourceLabel}</span>
                      <span className={styles.optional}>{copy.optionalTag}</span>
                    </div>
                    <div className={styles.chips} role="group" aria-label={copy.sourceLabel}>
                      {copy.sources.map(option => {
                        const selected = source === option.id;
                        return (
                          <Button
                            disabled={submitting}
                            key={option.id}
                            variant="plain"
                            type="button"
                            className={styles.chip}
                            aria-pressed={selected}
                            onClick={() => setSource(selected ? null : option.id)}
                          >
                            {option.label}
                          </Button>
                        );
                      })}
                    </div>
                    {source === 'other' && (
                      <input
                        type="text"
                        className={`${styles.input} ${styles.otherInput}`}
                        disabled={submitting}
                        aria-label={copy.otherPlaceholder}
                        value={sourceOther}
                        maxLength={120}
                        placeholder={copy.otherPlaceholder}
                        onChange={event => setSourceOther(event.target.value)}
                      />
                    )}
                  </div>

                  <div className={styles.field}>
                    <div className={styles.labelRow}>
                      <label className={styles.label} htmlFor={contactId}>
                        {copy.contactLabel}
                      </label>
                      <span className={styles.optional}>{copy.optionalTag}</span>
                    </div>
                    <input
                      id={contactId}
                      type="text"
                      className={styles.input}
                      disabled={submitting}
                      value={contact}
                      maxLength={120}
                      placeholder={copy.contactPlaceholder}
                      onChange={event => setContact(event.target.value)}
                    />
                  </div>

                  {verify && <p className={styles.optional} role="status">{copy.verifyAccount}</p>}
                </form>

                <div className={styles.footer}>
                  <Button variant="ghost" type="button" className={styles.cancelBtn} onClick={closeDialog}>
                    {copy.cancelLabel}
                  </Button>
                  <Button
                    variant="plain"
                    type="submit"
                    form={`${titleId}-form`}
                    className={styles.primaryBtn}
                    disabled={!canSubmit}
                  >
                    {submitting ? copy.submittingLabel : verify ? copy.verifyLabel : copy.submitLabel}
                  </Button>
                </div>
              </>
            ) : (
              <div className={styles.successBody} role="status" aria-live="polite">
                <div className={styles.successIcon} aria-hidden="true">
                  <RemixIcon name="checkbox-circle-fill" size={24} />
                </div>
                <h2 id={titleId} className={styles.successTitle}>{copy.successTitle}</h2>
                <p className={styles.successText}>{copy.successBody}</p>
                <div className={styles.successActions}>
                  <Button variant="ghost" type="button" className={styles.cancelBtn} onClick={resetForm}>
                    {copy.anotherLabel}
                  </Button>
                  <Button variant="plain" type="button" className={styles.primaryBtn} onClick={closeDialog}>
                    {copy.doneLabel}
                  </Button>
                </div>
              </div>
            )}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  ) : null;

  return (
    <>
      <Tooltip label={copy.triggerLabel} side={tooltipSide}>
        {triggerVariant === 'pill' ? (
          <Button
            variant="plain"
            type="button"
            className={styles.pillTrigger}
            aria-label={copy.triggerLabel}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={openDialog}
          >
            <RemixIcon name="chat-1-line" size={14} />
            <span className={styles.pillLabel}>{copy.pillLabel}</span>
          </Button>
        ) : (
          <IconButton
            variant="ghost"
            type="button"
            className={`motion-icon-button ${styles.trigger}`}
            aria-label={copy.triggerLabel}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={openDialog}
            icon={<RemixIcon name="chat-1-line" size={16} />}
          />
        )}
      </Tooltip>
      {modal}
      <StudioToastViewport {...toast} />
    </>
  );
}
