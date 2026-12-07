import { useI18n } from '../../i18n';
import { useComposerPrompt } from '../composerRequestContext';

/** A Markdown link label with the characters that would end or escape it written literally. */
const escapeLinkLabel = (label: string) => label.replace(/[\\[\]]/g, (character) => `\\${character}`);

/** The report as a Markdown link inside the fixed request, so the Agent reads the exact version the card showed. */
export const reportLinkMarkdown = (title: string, href: string) => `[${escapeLinkLabel(title)}](${href})`;

/**
 * Asks the current Agent for a visual report of one report version, through the workbench's Composer. Absent outside
 * the workbench; `unavailable` says why it cannot go right now: a turn is running, or a Mission profile is selected.
 */
export function useGenerateVisualReport(sessionId: string, report: { title: string; href: string }) {
  const { t } = useI18n();
  const prompt = useComposerPrompt(sessionId);
  const { request } = prompt;
  const unavailable = !request ? null : request.busy ? 'busy' : request.missionProfile ? 'planning' : null;
  return {
    available: Boolean(request),
    unavailable,
    sending: prompt.sending,
    failure: prompt.failure,
    run: async () => {
      if (unavailable) return;
      await prompt.send(
        t('investigationReader.card.generatePrompt', { report: reportLinkMarkdown(report.title, report.href) }),
      );
    },
  };
}
