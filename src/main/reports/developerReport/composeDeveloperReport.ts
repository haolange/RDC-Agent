import { code, field, heading } from './developerReportMarkdown';
import { imageAssets } from './developerReportAssets';
import {
  challengesChapter,
  claimsChapter,
  contractChapters,
  environmentChapter,
  evidenceChapter,
  goalPlanChapter,
  indexChapter,
  timelineChapter,
} from './developerReportChapters';
import { experimentsChapter, missionChapter } from './developerReportExperiments';
import { figuresChapter } from './developerReportFigures';
import { developerReportText } from './developerReportText';
import type { DeveloperReportDocument, DeveloperReportInput } from './developerReportTypes';

/**
 * The developer report as Markdown plus the images it embeds. A pure function of the collected records: every value
 * comes from a record or receipt, a chapter with no source says so, and the report contract is written as recorded.
 * Chapters follow the design book's developer report (14.2).
 */
export function composeDeveloperReport(input: DeveloperReportInput): DeveloperReportDocument {
  const t = developerReportText(input.language);
  const assets = imageAssets(t, input.images);
  const { manifest, record } = input.report;
  const front = [
    heading(1, record.title || manifest.title),
    [
      field(t('mission'), code(record.mission)),
      field(t('status'), code(manifest.status)),
      field(t('generated'), input.generatedAt),
    ].join('\n'),
    record.summary.trim(),
  ].filter(Boolean);
  // The index lists the images the chapters above it embedded, so it is composed last.
  const chapters = [
    goalPlanChapter(input, t),
    environmentChapter(input, t),
    timelineChapter(input, t),
    ...contractChapters(input, t),
    evidenceChapter(input, t, assets),
    claimsChapter(input, t),
    experimentsChapter(input, t, assets),
    challengesChapter(input, t),
    missionChapter(input, t),
    ...figuresChapter(input, t, assets),
  ];
  const markdown = [...front, ...chapters, indexChapter(input, t, assets)].join('\n\n') + '\n';
  return { markdown, assets: assets.list() };
}
