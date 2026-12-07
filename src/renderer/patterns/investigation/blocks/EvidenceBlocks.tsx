import { useI18n } from '../../../i18n';
import { cn } from '../../../lib/cn';
import { Badge } from '../../../ui/Badge';
import type { InvestigationBlockView, PixelSample } from '@shared/types/investigationVisualReport';

type View<T extends InvestigationBlockView['type']> = Extract<InvestigationBlockView, { type: T }>;

/**
 * Channels as read: integers above 1 are 8-bit values, anything else a normalized (possibly HDR) float. The swatch
 * clamps to the displayable range; the numbers stay as the tool returned them.
 */
function sampleColour([r, g, b]: PixelSample['rgba']): string {
  const eightBit = [r, g, b].some((channel) => channel > 1) && [r, g, b].every(Number.isInteger);
  const toByte = (channel: number) => Math.round(Math.min(Math.max(eightBit ? channel / 255 : channel, 0), 1) * 255);
  return `rgb(${toByte(r)}, ${toByte(g)}, ${toByte(b)})`;
}

const channelText = (channel: number) => (Number.isInteger(channel) ? String(channel) : channel.toFixed(3));

function Swatch({ sample }: { sample: PixelSample }) {
  return (
    <svg className="investigation-swatch" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <rect x="0.5" y="0.5" width="13" height="13" rx="2" fill={sampleColour(sample.rgba)} />
    </svg>
  );
}

/**
 * Colour readings per sample point and state: a swatch and the channels, or "unchanged" where a reading equals the
 * first state of its row, so the points that moved stand out.
 */
export function PixelSamplesBlock({ view }: { view: View<'pixelSamples'> }) {
  const { t } = useI18n();
  return (
    <div className="presentation-figure">
      <div className="presentation-block-title">{view.title}</div>
      <div className="presentation-table-scroll">
        <table className="presentation-table investigation-pixel-samples">
          <thead>
            <tr>
              <td />
              {view.columns.map((column, index) => (
                <th key={`${index}:${column}`} scope="col">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.rows.map((row, rowIndex) => (
              <tr key={`${rowIndex}:${row.label}`}>
                <th scope="row">{row.label}</th>
                {row.cells.map((sample, index) => {
                  const channels = sample.rgba.flatMap((channel) => (channel === null ? [] : [channelText(channel)]));
                  return (
                    <td key={index} className={cn(sample.unchanged && 'is-unchanged')}>
                      <span className="investigation-sample">
                        <Swatch sample={sample} />
                        {sample.unchanged ? (
                          <span tabIndex={0} data-tooltip={channels.join(', ')}>
                            {t('presentation.unchanged')}
                          </span>
                        ) : (
                          <span>{channels.join(', ')}</span>
                        )}
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Claims and evidence in the order they argue, each as recorded with how far it holds. */
export function EvidenceChainBlock({ view }: { view: View<'evidenceChain'> }) {
  const { t } = useI18n();
  return (
    <div className="presentation-figure">
      <div className="presentation-block-title">{view.title}</div>
      <ol className="investigation-chain">
        {view.items.map((item) => (
          <li
            key={item.kind === 'claim' ? item.claimId : item.evidenceId}
            className={cn('investigation-chain-item', `is-${item.kind}`)}
          >
            <span className="investigation-chain-text">{item.kind === 'claim' ? item.statement : item.summary}</span>
            <Badge variant="outline">
              {item.kind === 'claim'
                ? t(`investigationReader.report.verification.${item.verification}`)
                : t(`investigationReader.blocks.epistemic.${item.epistemic}`)}
            </Badge>
          </li>
        ))}
      </ol>
    </div>
  );
}
