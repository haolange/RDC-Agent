import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import type { DeveloperReportText } from './developerReportText';
import type { DeveloperReportAsset } from './developerReportTypes';
import type { FigureImage, MeasuredPhase } from '@shared/types/investigationFigures';

const PHASE_LABELS = {
  baseline: 'phaseBaseline',
  variant: 'phaseVariant',
  restored: 'phaseRestored',
} as const satisfies Record<MeasuredPhase, Parameters<DeveloperReportText>[0]>;

const ROLE_LABELS = {
  before: 'roleBefore',
  after: 'roleAfter',
  diff: 'roleDiff',
} as const satisfies Record<NonNullable<FigureImage['visualRole']>, Parameters<DeveloperReportText>[0]>;

/** What an image is in its figure: the role the experiment names, else the phase its receipt signed. */
export function imageLabel(t: DeveloperReportText, image: FigureImage): string {
  if (image.visualRole) return t(ROLE_LABELS[image.visualRole]);
  if (image.phase) return t(PHASE_LABELS[image.phase]);
  return t('images');
}

export interface ImageAssets {
  /** The Markdown for one figure image: a relative image link, or a note when its bytes no longer verify. */
  embed(image: FigureImage, label: string): string;
  /** Each verified image once, in first-embedded order. */
  list(): DeveloperReportAsset[];
}

/** Images go under `assets/`, named by content hash, so an image cited twice is stored once. */
export function imageAssets(t: DeveloperReportText, readable: ReadonlyMap<string, { extension: string }>): ImageAssets {
  const assets = new Map<string, DeveloperReportAsset>();
  return {
    embed(image, label) {
      const hash = bareInvestigationHash(image.expectedHash);
      const stored = readable.get(hash);
      if (!stored) return `*${label}*: ${t('imageUnreadable')}`;
      const asset = assets.get(hash) ?? {
        path: `assets/${hash.slice(0, 16)}.${stored.extension}`,
        uri: image.uri,
        expectedHash: image.expectedHash,
      };
      assets.set(hash, asset);
      return `![${label.replace(/[[\]]/g, '')}](${asset.path})`;
    },
    list: () => [...assets.values()],
  };
}
