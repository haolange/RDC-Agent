import { useRef, useState } from 'react';
import { Disclosure } from '../../../../ui/Disclosure';
import { Button } from '../../../../ui/Button';
import { motionScrollBehavior } from '../../../../lib/motion';
import { useI18n } from '../../../../i18n';
import { CHAPTER_LABEL_KEYS } from '../knowledgeCenterLabels';
import {
  hasReadableCaseChapter,
  isCaseRecord,
  parseChapterValue,
  withoutInternalReferences,
} from '../knowledgeCaseValues';
import { bodyWithoutTitle, markdownOutline } from '../knowledgeOutline';
import { PlainButton } from '../../../../ui/PlainButton';
import { CaseChapterContent } from './CaseChapterContent';
import { KnowledgeCardImages } from './KnowledgeCardImages';
import { KnowledgeMarkdown } from './KnowledgeMarkdown';
import type { KnowledgeCardDetail, KnowledgeCaseChapter } from '@shared/types/knowledge';

/** An outline earns its place once there are a few sections to move between. */
const OUTLINE_MIN_ENTRIES = 3;

/**
 * A case reads like a write-up: what was seen, the evidence, why it happened, the fix and how it was verified, then
 * where it applies. The claim is the lead sentence under the title, not a section of its own.
 */
const CASE_READING_ORDER: readonly KnowledgeCaseChapter[] = [
  'symptoms',
  'evidence',
  'rootCause',
  'fix',
  'experimentVerification',
  'derived',
  'negative',
  'openChallenges',
  'scopeExclusions',
];

const sameText = (left: string, right: string) => left.replace(/\s+/gu, '') === right.replace(/\s+/gu, '');

const DEFAULT_OPEN_CHAPTERS = new Set<KnowledgeCaseChapter>(['symptoms', 'rootCause', 'fix']);

function chapterEntryCount(content: string | undefined): number | null {
  if (!content) return null;
  const parsed = parseChapterValue(content);
  if (parsed === undefined) return null;
  const cleaned = withoutInternalReferences(parsed);
  if (Array.isArray(cleaned)) return cleaned.length;
  if (isCaseRecord(cleaned)) return Object.keys(cleaned).length;
  return null;
}

function CaseChapters({ card, chapters }: { card: KnowledgeCardDetail; chapters: KnowledgeCaseChapter[] }) {
  const { t } = useI18n();
  const [openChapters, setOpenChapters] = useState<ReadonlySet<KnowledgeCaseChapter>>(() => {
    const initial = chapters.filter((entry) => DEFAULT_OPEN_CHAPTERS.has(entry));
    return new Set(initial.length > 0 ? initial : chapters.slice(0, 1));
  });

  if (chapters.length === 1) {
    const chapter = chapters[0]!;
    return (
      <section className="knowledge-case-section" key={chapter} data-chapter={chapter}>
        <h2>{t(CHAPTER_LABEL_KEYS[chapter])}</h2>
        <CaseChapterContent spaceId={card.spaceId} chapter={chapter} content={card.chapters![chapter]!} />
      </section>
    );
  }

  const allExpanded = chapters.every((entry) => openChapters.has(entry));
  const toggleAll = () => {
    setOpenChapters(allExpanded ? new Set() : new Set(chapters));
  };
  const setChapterOpen = (chapter: KnowledgeCaseChapter, open: boolean) => {
    setOpenChapters((current) => {
      const next = new Set(current);
      if (open) next.add(chapter);
      else next.delete(chapter);
      return next;
    });
  };

  return (
    <div className="knowledge-inspector" data-testid="knowledge-case-inspector">
      <div className="knowledge-inspector-toolbar">
        <Button variant="ghost" size="sm" data-testid="knowledge-case-toggle-all" onClick={toggleAll}>
          {allExpanded ? t('knowledgeCenter.collapseAll') : t('knowledgeCenter.expandAll')}
        </Button>
      </div>
      <div className="knowledge-inspector-stack">
        {chapters.map((chapter) => {
          const content = card.chapters![chapter]!;
          const count = chapterEntryCount(content);
          const open = openChapters.has(chapter);
          return (
            <section className="knowledge-inspector-section" key={chapter} data-chapter={chapter}>
              <Disclosure
                className="knowledge-inspector-disclosure"
                triggerClassName="knowledge-inspector-trigger"
                bodyClassName="knowledge-inspector-body knowledge-case-section"
                open={open}
                onOpenChange={(nextOpen) => setChapterOpen(chapter, nextOpen)}
                summary={t(CHAPTER_LABEL_KEYS[chapter])}
                trailing={count !== null ? <span className="knowledge-inspector-count">{count}</span> : undefined}
              >
                <CaseChapterContent spaceId={card.spaceId} chapter={chapter} content={content} />
              </Disclosure>
            </section>
          );
        })}
      </div>
    </div>
  );
}

/** The card's reading body: its claim, images, an outline for long notes, then its chapters or Markdown. */
export function KnowledgeCardDocument({ card }: { card: KnowledgeCardDetail }) {
  const { t } = useI18n();
  const textRef = useRef<HTMLDivElement>(null);
  const chapters =
    card.type === 'case' && card.chapters
      ? CASE_READING_ORDER.filter((chapter) => hasReadableCaseChapter(card.chapters?.[chapter]))
      : null;
  const claim = card.chapters?.claim?.trim();
  const lead = claim && !sameText(claim, card.title) ? claim : null;
  const body = !chapters?.length ? bodyWithoutTitle(card.body, card.title) : '';
  const outline = markdownOutline(body)
    .filter((heading) => heading.level <= 3)
    .map((heading) => heading.title);
  const jumpTo = (index: number) => {
    textRef.current
      ?.querySelectorAll('h1, h2, h3')
      [index]?.scrollIntoView({ block: 'start', behavior: motionScrollBehavior() });
  };

  return (
    <div className="knowledge-center-document">
      {lead ? <p className="knowledge-case-claim">{lead}</p> : null}
      {card.images?.length ? (
        <KnowledgeCardImages
          key={JSON.stringify(['images', card.spaceId, card.cardId])}
          spaceId={card.spaceId}
          images={card.images}
          title={card.title}
        />
      ) : null}
      {outline.length >= OUTLINE_MIN_ENTRIES ? (
        <nav
          className="knowledge-center-chapters"
          aria-label={t('knowledgeCenter.outline')}
          data-testid="knowledge-center-chapters"
        >
          {outline.map((label, index) => (
            <PlainButton
              key={`${label}:${index}`}
              className="knowledge-center-outline-link"
              onClick={() => jumpTo(index)}
            >
              {label}
            </PlainButton>
          ))}
        </nav>
      ) : null}
      {chapters?.length ? (
        <CaseChapters key={JSON.stringify([card.spaceId, card.cardId])} card={card} chapters={chapters} />
      ) : (
        <div ref={textRef} className="knowledge-center-markdown">
          <KnowledgeMarkdown content={body} spaceId={card.spaceId} />
        </div>
      )}
    </div>
  );
}
