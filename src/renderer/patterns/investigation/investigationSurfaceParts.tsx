import { VERIFICATION_LEVELS } from '@shared/types/renderdocInvestigation';
import { Badge } from '../../ui/Badge';
import { useI18n } from '../../i18n';
import { InvestigationBlock, isInvestigationBlock } from './blocks/InvestigationBlock';

/** An investigation surface's own components: main resolves only surface and investigation components into one. */
export function renderInvestigationBlock(view: { type: string }) {
  if (!isInvestigationBlock(view)) throw new Error(`An investigation surface holds no ${view.type} component`);
  return <InvestigationBlock view={view} />;
}

const LEVELS: ReadonlySet<string> = new Set(VERIFICATION_LEVELS);

/** A callout's claim verification, as the review page names it. */
function VerificationBadge({ level }: { level: string }) {
  const { t } = useI18n();
  if (!LEVELS.has(level)) throw new Error(`${level} is not a verification level`);
  return (
    <Badge variant="outline">
      {t(`investigationReader.report.verification.${level as (typeof VERIFICATION_LEVELS)[number]}`)}
    </Badge>
  );
}

export const renderVerification = (level: string) => <VerificationBadge level={level} />;
