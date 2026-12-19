import { Button } from 'open-design-ui/button';
import { useMemo, useRef, useState } from 'react';
import { isStreamableHttpTransport } from '../../../shared/integration';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { AgentConnectionDialog } from './AgentConnectionDialog';
import { McpClientAvatar } from './McpClientAvatar';
import { mcpClients, supportsConnection, supportsLocalConnection, type McpClient } from './mcpClients';
import { SkillCard, SkillsPage } from './SkillsPage';
import { motionSkills, type MotionSkill } from './skillCatalog';
import { useIntegrationInfo } from './useIntegrationInfo';
import '../../../packages/design-system/studio/mcp.css';
import './PluginsPage.css';

const FEATURED_SKILL_IDS = [
  'motionmaxxing',
  'openmotion-growth-teardown',
  'openmotion-design-styles',
  'openmotion-sale-promo',
  'video-shotcraft',
  'higgsfield-product-photoshoot',
  'higgsfield-faceless-video',
  'openmotion-paper-collage-explainer',
  'openmotion-whiteboard-doodle',
  'three-js',
  'motion',
  'anime-js',
] as const;

const CLIENT_DESCRIPTIONS: Record<McpClient, { badge: string; cloudBadge?: string; summary: string; cloudSummary?: string }> = {
  codex: {
    badge: 'CLI & App',
    summary: 'Connect Codex CLI or desktop via local stdio MCP to build and edit projects in your workspace.',
    cloudSummary: 'Connect Codex CLI or desktop via Streamable HTTP MCP to build and edit projects in your workspace.',
  },
  claude: {
    badge: 'CLI',
    summary: 'Add OpenMotion MCP in Claude Code to create motion scenes, manage assets and review drafts.',
  },
  cursor: {
    badge: 'MCP Config',
    summary: 'Merge the local MCP server snippet into Cursor settings to drive OpenMotion from Agent chat.',
    cloudSummary: 'Add the Streamable HTTP MCP server to Cursor settings to drive OpenMotion from Agent chat.',
  },
  deepseek: {
    badge: 'Harness',
    summary: 'Attach OpenMotion to DeepSeek Harness as a Cordis MCP plugin for long-running video tasks.',
  },
  desktop: {
    badge: 'Desktop',
    summary: 'Configure Claude Desktop local MCP JSON to discover templates, Skills and workspace tools.',
    cloudSummary: 'Connect Claude Desktop via Streamable HTTP MCP to discover templates, Skills and workspace tools.',
  },
  chatgpt: {
    badge: 'Cloud',
    summary: 'Connect ChatGPT over HTTPS Streamable HTTP MCP with OAuth to drive your cloud workspace.',
  },
  mcp: {
    badge: 'stdio',
    cloudBadge: 'HTTP',
    summary: 'Use the standard local stdio MCP configuration or Streamable HTTP with any compatible client.',
    cloudSummary: 'Connect any MCP-compatible client to your workspace using Streamable HTTP MCP.',
  },
};

export function PluginsPage({
  skillId,
  onSkillChange,
  onOpenMcp,
  onOpenAllSkills,
  hasProject = false,
}: {
  previewsEnabled?: boolean;
  skillId: string | null;
  onSkillChange: (id: string | null) => void;
  onOpenMcp: (client?: McpClient) => void;
  onOpenAllSkills: () => void;
  hasProject?: boolean;
}) {
  const { t } = useI18n();
  const { info } = useIntegrationInfo();
  const isHttpTransport = isStreamableHttpTransport(info?.transport);
  const [activeMcpClient, setActiveMcpClient] = useState<McpClient | null>(null);
  const mcpTriggerRef = useRef<HTMLElement | null>(null);

  const supportedClients = useMemo(
    () => (isHttpTransport
      ? mcpClients.filter(client => supportsConnection(client, info))
      : mcpClients.filter(supportsLocalConnection)),
    [info, isHttpTransport],
  );

  const featuredSkills = useMemo(() => {
    const byId = new Map(motionSkills.map(skill => [skill.id, skill]));
    const picked = FEATURED_SKILL_IDS.map(id => byId.get(id)).filter((skill): skill is MotionSkill => Boolean(skill));
    return picked.length ? picked : motionSkills.slice(0, 12);
  }, []);

  return (
    <div
      className="om-gallery-surface om-skills-page om-skills-library om-plugins-page"
      data-detail={Boolean(skillId) || undefined}
    >
      <div className="om-skills-main om-plugins-main">
        <main className="om-gallery-results" aria-labelledby="plugins-title">
          <section className="om-gallery-intro om-gallery-page-intro">
            <h1 id="plugins-title">{t('Plugins')}</h1>
            <p>{t('Connect supported AI tools via MCP and launch popular Agent Skills in one place.')}</p>
          </section>

          <section className="om-plugins-section" aria-labelledby="plugins-mcp-heading">
            <header className="om-plugins-section-header">
              <h2 id="plugins-mcp-heading">{t('MCP supported products')}</h2>
              <Button variant="ghost" className="om-button h-auto" onClick={() => onOpenMcp()}>
                <RemixIcon name="plug-line" size={16} />
                {t('Full MCP guide')}
                <RemixIcon name="arrow-right-line" size={15} />
              </Button>
            </header>

            <div className="om-plugins-mcp-grid">
              {supportedClients.map(client => {
                const meta = CLIENT_DESCRIPTIONS[client.id];
                const badge = isHttpTransport && meta.cloudBadge ? meta.cloudBadge : meta.badge;
                const summary = isHttpTransport && meta.cloudSummary ? meta.cloudSummary : meta.summary;
                return (
                  <Button
                    key={client.id}
                    variant="plain"
                    type="button"
                    className="om-card om-plugins-mcp-card"
                    data-interactive
                    data-client-id={client.id}
                    onClick={event => {
                      mcpTriggerRef.current = event.currentTarget;
                      setActiveMcpClient(client.id);
                    }}
                  >
                    <McpClientAvatar client={client} />
                    <div className="om-plugins-mcp-card-body">
                      <div className="om-plugins-mcp-card-title">
                        <strong>{t(client.name)}</strong>
                        <span className="om-badge">{badge}</span>
                      </div>
                      <p className="om-plugins-mcp-card-desc" title={t(summary)}>{t(summary)}</p>
                    </div>
                    <span className="om-plugins-mcp-card-cta">
                      {t('Connect')}
                    </span>
                  </Button>
                );
              })}
            </div>
          </section>

          <section className="om-plugins-section" aria-labelledby="plugins-skills-heading">
            <header className="om-plugins-section-header">
              <h2 id="plugins-skills-heading">{t('Featured skills')}</h2>
              <Button variant="ghost" className="om-button h-auto" onClick={onOpenAllSkills}>
                <RemixIcon name="apps-2-line" size={16} />
                {t('View all skills')}
                <RemixIcon name="arrow-right-line" size={15} />
              </Button>
            </header>

            <div className="om-gallery-masonry om-skills-grid om-plugins-skills-grid">
              {featuredSkills.map(skill => (
                <SkillCard
                  key={skill.id}
                  skill={skill}
                  name={t(skill.title)}
                  useWhen={t(skill.useWhen)}
                  selected={skill.id === skillId}
                  onSelect={() => onSkillChange(skill.id)}
                />
              ))}
            </div>

            <div className="om-plugins-skills-footer">
              <Button
                variant="plain"
                type="button"
                className="om-plugins-all-skills-cta"
                onClick={onOpenAllSkills}
              >
                <span>{t('View all skills')}</span>
                <span className="om-plugins-all-skills-arrow" aria-hidden="true">
                  <RemixIcon name="arrow-right-line" size={16} />
                </span>
              </Button>
            </div>
          </section>
        </main>
      </div>

      {skillId && (
        <SkillsPage
          detailOnly
          skillId={skillId}
          onSkillChange={onSkillChange}
          hasProject={hasProject}
        />
      )}

      {activeMcpClient && (
        <AgentConnectionDialog
          key={activeMcpClient}
          initialClient={activeMcpClient}
          returnFocus={mcpTriggerRef.current}
          onClose={() => setActiveMcpClient(null)}
          onOpenFullGuide={client => {
            setActiveMcpClient(null);
            onOpenMcp(client);
          }}
        />
      )}
    </div>
  );
}
