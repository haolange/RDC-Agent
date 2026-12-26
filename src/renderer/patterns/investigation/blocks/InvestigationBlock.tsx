import { diffLines } from '@shared/utils/lineDiff';
import { INVESTIGATION_BLOCK_TYPES, type InvestigationBlockView } from '@shared/types/investigationVisualReport';
import { useI18n } from '../../../i18n';
import { Badge } from '../../../ui/Badge';
import { DiffBlock } from '../../../ui/DiffBlock';
import { ChartBlock } from '../../presentation/ChartBlock';
import { ImageBlock } from '../../presentation/ImageBlocks';
import { usePresentationSurface } from '../../presentation/presentationSurface';
import { TableBlock } from '../../presentation/TableBlock';
import { ExperimentFigureView } from '../ExperimentFigure';
import { ReportClaims } from '../ReportClaims';
import { EvidenceChainBlock, PixelSamplesBlock } from './EvidenceBlocks';
import { PassGraphBlock } from './PassGraphBlock';
import { ResourceLifetimeBlock } from './ResourceLifetimeBlock';
import './investigation-blocks.css';

type View<T extends InvestigationBlockView['type']> = Extract<InvestigationBlockView, { type: T }>;

const INVESTIGATION_TYPES: ReadonlySet<string> = new Set(INVESTIGATION_BLOCK_TYPES);

/** Whether a block the presentation layer does not draw is one of the investigation's; main resolved both kinds. */
export function isInvestigationBlock(view: { type: string }): view is InvestigationBlockView {
  return INVESTIGATION_TYPES.has(view.type);
}

function PixelEvidenceBlock({ view }: { view: View<'pixelEvidence'> }) {
  const { t } = useI18n();
  const { x, y, width, height } = view.region;
  const region = t('investigationReader.blocks.region', { x, y, width, height });
  return (
    <div className="investigation-pixel-evidence">
      <ImageBlock view={{ type: 'image', image: view.image, region: view.region, caption: view.caption ?? region }} />
      <div className="investigation-pixel-readings">
        {view.caption ? <p className="investigation-block-hint">{region}</p> : null}
        <TableBlock view={{ type: 'table', title: t('investigationReader.blocks.readings'), table: view.readings }} />
      </div>
    </div>
  );
}

function ShaderDiffBlock({ view }: { view: View<'shaderDiff'> }) {
  const { t } = useI18n();
  return (
    <div className="presentation-figure">
      <div className="presentation-block-title">{view.title}</div>
      <DiffBlock
        lines={diffLines(view.before, view.after)}
        beforeLabel={t('presentation.before')}
        afterLabel={t('presentation.after')}
        fold={{ context: 3, label: (count) => t('investigationReader.blocks.diffUnchanged', { count }) }}
      />
      {view.caption ? <p className="presentation-block-caption">{view.caption}</p> : null}
    </div>
  );
}

/** Claims set against each other across captures: a row per question, a column per capture, a gap where none holds. */
function CaptureAlignmentBlock({ view }: { view: View<'captureAlignment'> }) {
  const { t } = useI18n();
  return (
    <div className="presentation-figure">
      <div className="presentation-block-title">{view.title}</div>
      <div className="presentation-table-scroll">
        <table className="presentation-table investigation-alignment">
          <thead>
            <tr>
              <td />
              {view.captures.map((capture, index) => (
                <th key={index} scope="col">
                  {capture}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.rows.map((row, index) => (
              <tr key={index}>
                <th scope="row">{row.axis}</th>
                {row.cells.map((cell, column) => (
                  <td key={column} className={cell ? undefined : 'is-unknown'}>
                    {cell ? (
                      <>
                        <span className="investigation-alignment-statement">{cell.statement}</span>
                        <Badge variant="outline">
                          {t(`investigationReader.report.verification.${cell.verification}`)}
                        </Badge>
                      </>
                    ) : (
                      t('investigationReader.blocks.unknownCell')
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** An investigation block, drawn from the records main read for it; the presentation frame around it is the caller's. */
export function InvestigationBlock({ view }: { view: InvestigationBlockView }) {
  const { t } = useI18n();
  const { sessionId } = usePresentationSurface();
  switch (view.type) {
    case 'claim':
      return <ReportClaims claims={[view.claim]} />;
    case 'experiment':
      return (
        <div className="presentation-figure">
          <div className="presentation-block-title">{view.experiment.intervention.type}</div>
          <ExperimentFigureView sessionId={sessionId} experiment={view.experiment} figure={view.figure} />
        </div>
      );
    case 'pixelEvidence':
      return <PixelEvidenceBlock view={view} />;
    case 'passGraph':
      return <PassGraphBlock view={view} />;
    case 'resourceLifetime':
      return <ResourceLifetimeBlock view={view} />;
    case 'gpuTiming':
      return (
        <>
          <ChartBlock view={{ type: 'chart', title: view.title, chart: view.chart }} />
          <p className="investigation-reader-note" role="note">
            {t('investigationReader.blocks.replayGainCaveat')}
          </p>
        </>
      );
    case 'shaderDiff':
      return <ShaderDiffBlock view={view} />;
    case 'captureAlignment':
      return <CaptureAlignmentBlock view={view} />;
    case 'pixelSamples':
      return <PixelSamplesBlock view={view} />;
    case 'evidenceChain':
      return <EvidenceChainBlock view={view} />;
  }
}
