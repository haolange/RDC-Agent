import { useState } from 'react';
import { useI18n } from '../../i18n';
import { reportLinkMarkdown, useVisualReportRequest, type VisualReportSendOutcome } from './visualReportRequestContext';

type GenerateState = { status: 'sending' } | { status: 'failed'; reason: unknown } | null;

const failureOf = (outcome: VisualReportSendOutcome | undefined): GenerateState =>
  outcome && (outcome.status === 'rejected' || outcome.status === 'unknown')
    ? { status: 'failed', reason: outcome.error || outcome.status }
    : null;

/**
 * Asks the current Agent for a visual report of one report version, through the workbench's Composer. Absent outside
 * the workbench; `unavailable` says why it cannot go right now.
 */
export function useGenerateVisualReport(sessionId: string, report: { title: string; href: string }) {
  const { t } = useI18n();
  const request = useVisualReportRequest();
  const [state, setState] = useState<GenerateState>(null);
  const run = async () => {
    if (!request || request.unavailable || state?.status === 'sending') return;
    setState({ status: 'sending' });
    const prompt = t('investigationReader.card.generatePrompt', {
      report: reportLinkMarkdown(report.title, report.href),
    });
    try {
      setState(failureOf(await request.send(sessionId, prompt)));
    } catch (reason) {
      setState({ status: 'failed', reason });
    }
  };
  return {
    available: Boolean(request),
    unavailable: request?.unavailable ?? null,
    sending: state?.status === 'sending',
    failure: state?.status === 'failed' ? state.reason : undefined,
    run,
  };
}
