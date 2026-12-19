import { Button } from 'open-design-ui/button';
import { Component, type ReactNode } from 'react';
import { captureStudioRenderCrash, rememberStudioCrashFrame } from '@openmotion/observability/browser';
import { RecoveryScreen } from '../components/RecoveryScreen';
import { errorNoticeMessage } from '../components/ui/errorNoticeMessage';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { useCommunityLink } from '../motion/CommunityLink';
import { DiagnosticExport } from '../motion/DiagnosticExport';
import { recordBrowserDiagnostic } from '../motion/diagnostics';

/**
 * Page-level boundary for workspace routes outside Settings. A render failure
 * in one page shows a generic recovery surface that fills the content area,
 * while the App Shell and the other mounted routes keep working.
 */
export class RouteErrorBoundary extends Component<{ children: ReactNode }, { message: string | null }> {
  state: { message: string | null } = { message: null };
  static getDerivedStateFromError(error: unknown) {
    rememberStudioCrashFrame(error);
    // ErrorNotice also records its message. Keep the chunk recovery guidance
    // without passing it the original exception text or a module URL.
    const chunk = 'Interface resources could not be loaded. Reload the editor to try again.';
    try {
      if (error instanceof Error && errorNoticeMessage(error.message) === chunk) return { message: chunk };
    } catch { /* A thrown value may not expose a readable message. */ }
    return { message: 'Something went wrong' };
  }
  componentDidCatch(error: unknown) {
    const site = captureStudioRenderCrash(error, 'RouteErrorBoundary');
    recordBrowserDiagnostic('route_error', 'Route render failed', site, 'route_error:' + site);
  }
  render() {
    if (!this.state.message) return this.props.children;
    return <RouteError message={this.state.message} retry={() => this.setState({ message: null })} />;
  }
}

function RouteError({ message, retry }: { message: string; retry: () => void }) {
  const { t } = useI18n();
  // Same locale-routed community (Feishu for zh-CN, Discord otherwise) as the sidebar link.
  const { href, platform } = useCommunityLink();
  const community = (
    <a className="om-button" data-route-error-community href={href} target="_blank" rel="noopener noreferrer">
      {t('Join us on {platform}', { platform })}<RemixIcon name="external-link-line" size={15} />
    </a>
  );
  const note = t('Logs are redacted and stay on your device. Still stuck? Send us the ZIP on {platform}.', { platform });
  return (
    <div className="om-route-error" data-route-error>
      <RecoveryScreen title={t('This page ran into a problem')} message={message}
        diagnostics={<DiagnosticExport action={community} note={note} />}>
        <Button variant="ghost" className="om-button h-auto" data-primary onClick={retry}>{t('Try again')}</Button>
        <Button variant="ghost" className="om-button h-auto" onClick={() => window.location.reload()}>{t('Reload Studio')}</Button>
      </RecoveryScreen>
    </div>
  );
}
