import { useI18n } from '../../../i18n';
import { cn } from '../../../lib/cn';
import { fitLabel } from '../../../ui/charts/barChartLayout';
import { linearScale } from '../../../ui/charts/chartScale';
import { useChartWidth } from '../../../ui/charts/useChartWidth';
import { BlockData } from './BlockData';
import type { InvestigationBlockView, ResourceAccess } from '@shared/types/investigationVisualReport';

type LifetimeView = Extract<InvestigationBlockView, { type: 'resourceLifetime' }>;

const LANE_HEIGHT = 24;
const AXIS_HEIGHT = 24;
const TOP = 4;
const MARK = 4;
const CHAR_WIDTH = 7;
const ACCESSES: readonly ResourceAccess[] = ['read', 'write', 'readWrite', 'bound'];

/** Each access has its own shape as well as its own hue, so the marks read without colour. */
function AccessMark({ access, x, y }: { access: ResourceAccess; x: number; y: number }) {
  const className = cn('resource-lifetime-mark', `is-${access}`);
  if (access === 'write')
    return <rect className={className} x={x - MARK} y={y - MARK} width={MARK * 2} height={MARK * 2} rx={1} />;
  if (access === 'readWrite')
    return (
      <path
        className={className}
        d={`M${x},${y - MARK - 1} L${x + MARK + 1},${y} L${x},${y + MARK + 1} L${x - MARK - 1},${y} z`}
      />
    );
  return <circle className={className} cx={x} cy={y} r={MARK} />;
}

/**
 * Which events touch each resource and how, on one event axis: a lane per resource, its span from first to last use,
 * and a mark per access. A partial tool result says so above the figure.
 */
export function ResourceLifetimeBlock({ view }: { view: LifetimeView }) {
  const { t } = useI18n();
  const { ref, width } = useChartWidth<HTMLDivElement>();
  const labelWidth = Math.min(160, Math.round(width * 0.3));
  const plot = { left: labelWidth + 8, right: width - 8 };
  const events = view.lanes.flatMap((lane) => lane.marks.map((mark) => mark.eventId));
  const scale = linearScale(events.length ? events : [0], [plot.left, plot.right], 6, 'span');
  const height = TOP + view.lanes.length * LANE_HEIGHT + AXIS_HEIGHT;
  const axisY = TOP + view.lanes.length * LANE_HEIGHT;
  const accessLabel = (access: ResourceAccess) => t(`investigationReader.blocks.access.${access}`);

  return (
    <div className="presentation-figure investigation-resource-lifetime">
      <div className="presentation-block-title">{view.title}</div>
      {view.incomplete ? (
        <p className="investigation-reader-note" role="note">
          {t('investigationReader.blocks.usageIncomplete')}
        </p>
      ) : null}
      <figure className="ui-chart">
        <div ref={ref} className="ui-chart-frame">
          <svg
            className="ui-chart-svg"
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={view.title}
          >
            {scale.ticks.map((tick) => (
              <g key={tick}>
                <line className="ui-chart-grid" x1={scale.at(tick)} x2={scale.at(tick)} y1={TOP} y2={axisY} />
                <text className="ui-chart-tick" x={scale.at(tick)} y={height - 6} textAnchor="middle">
                  {tick}
                </text>
              </g>
            ))}
            <text className="ui-chart-tick" x={labelWidth} y={height - 6} textAnchor="end">
              {t('investigationReader.blocks.event')}
            </text>
            {view.lanes.map((lane, index) => {
              const y = TOP + index * LANE_HEIGHT + LANE_HEIGHT / 2;
              const xs = lane.marks.map((mark) => scale.at(mark.eventId));
              return (
                <g key={`${index}:${lane.label}`}>
                  <text
                    className="ui-chart-category"
                    x={labelWidth}
                    y={y}
                    textAnchor="end"
                    dominantBaseline="middle"
                    data-tooltip={lane.label}
                    aria-hidden="true"
                  >
                    {fitLabel(lane.label, Math.floor(labelWidth / CHAR_WIDTH))}
                  </text>
                  {xs.length > 1 ? (
                    <line className="resource-lifetime-span" x1={Math.min(...xs)} x2={Math.max(...xs)} y1={y} y2={y} />
                  ) : null}
                  {lane.marks.map((mark) => (
                    <g
                      key={`${mark.eventId}:${mark.access}`}
                      aria-hidden="true"
                      data-tooltip={t('investigationReader.blocks.accessAt', {
                        resource: lane.label,
                        access: accessLabel(mark.access),
                        event: mark.eventId,
                      })}
                    >
                      <AccessMark access={mark.access} x={scale.at(mark.eventId)} y={y} />
                    </g>
                  ))}
                </g>
              );
            })}
          </svg>
        </div>
      </figure>
      <div className="investigation-block-legend" aria-hidden="true">
        {ACCESSES.filter((access) => view.lanes.some((lane) => lane.marks.some((mark) => mark.access === access))).map(
          (access) => (
            <span key={access} className="investigation-block-legend-item">
              <svg width={12} height={12} className="resource-lifetime-legend-mark">
                <AccessMark access={access} x={6} y={6} />
              </svg>
              {accessLabel(access)}
            </span>
          ),
        )}
      </div>
      <BlockData
        caption={view.title}
        columns={[
          t('investigationReader.blocks.resource'),
          t('investigationReader.blocks.event'),
          t('investigationReader.blocks.access'),
        ]}
        rows={view.lanes.flatMap((lane) =>
          lane.marks.map((mark) => [lane.label, String(mark.eventId), accessLabel(mark.access)]),
        )}
      />
    </div>
  );
}
