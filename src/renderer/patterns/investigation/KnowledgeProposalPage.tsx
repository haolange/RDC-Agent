import { type ComponentProps } from 'react';
import {
  bareInvestigationHash,
  investigationRecordLink,
  parseInvestigationRecordLink,
  type InvestigationContentRef,
  type KnowledgeProposal,
  type KnowledgeProposalItem,
  type KnowledgeProposalNegative,
} from '@shared/types/renderdocInvestigation';
import { useI18n, type TranslationKey } from '../../i18n';
import { Badge } from '../../ui/Badge';
import { MarkdownLink } from '../Markdown/MarkdownLink';
import { MessageMarkdown } from '../Markdown/MessageMarkdown';
import { MarkdownSourceProvider, type MarkdownSource } from '../Markdown/markdownSources';
import type { KnowledgeCardType, KnowledgeScope, KnowledgeScopeAxis } from '@shared/types/knowledge';

const prefix = 'investigationReader.proposal' as const;
const NO_SOURCES: readonly MarkdownSource[] = [];

const CARD_TYPE_KEYS: Record<KnowledgeCardType, TranslationKey> = {
  fact: 'knowledgeCenter.typeFact',
  constraint: 'knowledgeCenter.typeConstraint',
  pattern: 'knowledgeCenter.typePattern',
  procedure: 'knowledgeCenter.typeProcedure',
  case: 'knowledgeCenter.typeCase',
  model: 'knowledgeCenter.typeModel',
};

const NEGATIVE_FIELDS: ReadonlyArray<keyof KnowledgeProposalNegative> = [
  'when',
  'whatFailed',
  'why',
  'evidence',
  'doNotRetryUnless',
];

type LinkProps = Pick<ComponentProps<typeof MarkdownLink>, 'children' | 'href'>;
const renderTextLink = (props: LinkProps) => <MarkdownLink {...props} />;

/** A source record opens in the reader; a tool result or other session artifact is named without a link. */
function SourceRef({ source, label }: { source: InvestigationContentRef; label: string }) {
  const link = investigationRecordLink(source.uri, `sha256:${bareInvestigationHash(source.expectedHash)}`);
  return parseInvestigationRecordLink(link) ? <MarkdownLink href={link}>{label}</MarkdownLink> : <span>{label}</span>;
}

/** The axes the item applies to, each as its Knowledge Center label and value; exclusions follow as "not". */
function scopeLines(scope: KnowledgeScope, t: (key: TranslationKey) => string): Array<[string, string]> {
  const { exclusions, ...axes } = scope;
  const axisLabel = (axis: string) => t(`knowledgeCenter.scope.${axis as KnowledgeScopeAxis}`);
  const included = Object.entries(axes).flatMap(([axis, value]): Array<[string, string]> =>
    value ? [[axisLabel(axis), value]] : [],
  );
  const excluded = Object.entries(exclusions ?? {}).flatMap(([axis, values]): Array<[string, string]> =>
    values.length ? [[`${t(`${prefix}.excluded`)} · ${axisLabel(axis)}`, values.join(', ')]] : [],
  );
  return [...included, ...excluded];
}

function ProposalItem({ item }: { item: KnowledgeProposalItem }) {
  const { t } = useI18n();
  const scope = scopeLines(item.scope, t);
  return (
    <section>
      <h3>{item.title}</h3>
      <span className="investigation-report-claim-tags">
        <Badge variant="outline">{t(`${prefix}.action.${item.action}`)}</Badge>
        <Badge variant="outline">{t(CARD_TYPE_KEYS[item.type])}</Badge>
        <Badge variant="outline">{t(`investigationReader.report.verification.${item.verification.level}`)}</Badge>
      </span>
      <MessageMarkdown content={item.body} renderLink={renderTextLink} />
      <dl className="investigation-report-pairs">
        <div>
          <dt>{t(`${prefix}.rationale`)}</dt>
          <dd>{item.rationale}</dd>
        </div>
        <div>
          <dt>{t(`${prefix}.verification`)}</dt>
          <dd>{item.verification.note}</dd>
        </div>
        {scope.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
        {item.relatedCards.length ? (
          <div>
            <dt>{t(`${prefix}.relatedCards`)}</dt>
            <dd>{t(`${prefix}.relatedCardCount`, { count: item.relatedCards.length })}</dd>
          </div>
        ) : null}
      </dl>
      {item.negative ? (
        <>
          <h4>{t(`${prefix}.negative`)}</h4>
          <dl className="investigation-report-pairs">
            {NEGATIVE_FIELDS.map((field) => (
              <div key={field}>
                <dt>{t(`${prefix}.negative.${field}`)}</dt>
                <dd>{item.negative?.[field]}</dd>
              </div>
            ))}
          </dl>
        </>
      ) : null}
      <h4>{t(`${prefix}.sources`)}</h4>
      <ul className="investigation-reader-items">
        {item.sourceRefs.map((ref, index) => (
          <li key={`${ref.uri}#${ref.expectedHash}`}>
            <SourceRef source={ref} label={t(`${prefix}.source`, { index: index + 1 })} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Knowledge distilled from the investigation, item by item: what it adds or changes, where it applies, how it was
 * verified and what it rests on. Sources open in the reader; creating a Candidate is the user's choice in the chat.
 */
export function KnowledgeProposalPage({ sessionId, proposal }: { sessionId: string; proposal: KnowledgeProposal }) {
  return (
    <MarkdownSourceProvider sources={NO_SOURCES} sessionId={sessionId}>
      <div className="investigation-report">
        {proposal.items.map((item, index) => (
          <ProposalItem key={`${index}:${item.title}`} item={item} />
        ))}
      </div>
    </MarkdownSourceProvider>
  );
}
