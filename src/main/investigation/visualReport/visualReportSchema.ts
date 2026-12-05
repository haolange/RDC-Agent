import { z, type ZodType } from 'zod';
import { MEASURED_PHASES } from '@shared/types/investigationFigures';
import { VALUE_OPS, VISUAL_REPORT_LIMITS as LIMITS } from '@shared/types/investigationVisualReport';
import { VALUE_FORMATS } from '@shared/types/presentationBlocks';
import { INVESTIGATION_MISSIONS } from '@shared/types/renderdocInvestigation';
import { SAMPLE_STATS } from '@shared/utils/sampleStats';
import type { VisualBlock, VisualReportRecord } from '@shared/types/investigationVisualReport';

const text = (max: number) => z.string().trim().min(1).max(max);
const title = text(LIMITS.title);
const caption = text(LIMITS.caption).optional();
const format = z.enum(VALUE_FORMATS);

/** Pictures travel only through image blocks, by the bytes the evidence cites; prose and diagrams cannot embed one. */
const imageFree = (max: number) =>
  text(max).refine((value) => !value.includes('![') && !value.includes('session://'), {
    message: 'images go in image or imageCompare blocks; text and diagrams cannot reference one',
  });

const evidencePointer = {
  evidenceId: text(128).describe('EvidenceRecord.evidenceId inside the report closure.'),
  artifact: text(512).describe("One of that Evidence record's artifactRefs URIs; its hash comes from the record."),
  pointer: z
    .string()
    .max(LIMITS.pointer)
    .regex(/^(\/.*)?$/, 'an RFC 6901 pointer starts with "/"')
    .describe(
      "RFC 6901 pointer into the tool result's JSON text; an RDC call's text is {result, receipt, ...}, so pointers start /result/.",
    ),
};

const measurementSource = z
  .object({
    from: z.literal('measurement'),
    experimentId: text(128),
    phase: z.enum(MEASURED_PHASES),
    stat: z.enum(SAMPLE_STATS),
    eventId: z.number().int().nonnegative().optional().describe('Narrows event durations or counters to one draw.'),
    counterId: z.number().int().optional().describe('Required for counter measurements.'),
  })
  .strict()
  .describe('One statistic of one phase of a closed experiment whose five receipts verify; the unit is the method’s.');

const evidenceSource = z
  .object({ from: z.literal('evidence'), ...evidencePointer })
  .strict()
  .describe('A finite number at a pointer in a cited tool result.');

const valueSource = z.discriminatedUnion('from', [measurementSource, evidenceSource]);

const valueExpr = z.union([
  valueSource,
  z
    .object({ op: z.enum(VALUE_OPS), a: valueSource, b: valueSource })
    .strict()
    .describe('delta = b − a, ratio = b / a, percentChange = (b − a) / |a|; derivations do not nest.'),
]);

const rowsBinding = z
  .object({
    ...evidencePointer,
    columns: z
      .array(z.object({ key: text(64), label: text(80), format: format.optional() }).strict())
      .min(1)
      .max(LIMITS.tableColumns)
      .refine((columns) => new Set(columns.map((column) => column.key)).size === columns.length, {
        message: 'column keys must be distinct',
      }),
  })
  .strict()
  .describe(
    'An array of objects at the pointer; each column key must occur in some row, rows without it show it empty.',
  );

const imageBinding = z
  .object({ uri: text(512), expectedHash: text(80) })
  .strict()
  .describe('A receipted image the report’s evidence or experiments cite, by its sha256.');

const region = z
  .object({
    x: z.number().nonnegative(),
    y: z.number().nonnegative(),
    width: z.number().positive(),
    height: z.number().positive(),
  })
  .strict()
  .describe('A rectangle in the image’s own pixels.');

const metricBlock = z
  .object({
    type: z.literal('metric'),
    label: title,
    value: valueExpr,
    compareTo: valueExpr.optional().describe('Shown as compareTo → value.'),
    format: format.optional().describe('Must agree with a measurement’s unit; defaults to it, else number.'),
    caption,
  })
  .strict();

const imageCompareBlock = z
  .object({
    type: z.literal('imageCompare'),
    title,
    before: imageBinding,
    after: imageBinding,
    diff: imageBinding.optional(),
    caption,
  })
  .strict();

const chartBlock = z
  .object({
    type: z.literal('chart'),
    kind: z.enum(['bar', 'line', 'timeline']),
    title,
    source: z.discriminatedUnion('from', [
      z
        .object({
          from: z.literal('measurement'),
          experimentId: text(128),
          eventIds: z
            .array(z.number().int().nonnegative())
            .min(1)
            .max(LIMITS.chartCategories)
            .optional()
            .describe('The draws to chart, in this order; required when the experiment measured more draws than fit.'),
          counterId: z.number().int().optional().describe('The counter to chart; required for counter measurements.'),
        })
        .strict()
        .describe('The experiment’s measured phases as series (bar or line).'),
      z
        .object({ from: z.literal('rows'), rows: rowsBinding, category: text(64) })
        .strict()
        .describe('category names the label column; other columns are numeric series, or start then end (timeline).'),
    ]),
    format: format.optional(),
  })
  .strict();

const recordCite = z
  .union([z.object({ claimId: text(128) }).strict(), z.object({ evidenceId: text(128) }).strict()])
  .describe(
    'A claim or evidence of the report closure; its epistemic status sets the line: observed solid, else dashed.',
  );

const textBinding = z
  .object(evidencePointer)
  .strict()
  .describe('A string at a pointer in a cited tool result, such as shader source.');

const columnKey = text(64).describe('A key of source.columns.');

const investigationBlocks = [
  z
    .object({ type: z.literal('claim'), claimId: text(128) })
    .strict()
    .describe('One report claim as recorded: statement, verification level, root cause.'),
  z
    .object({ type: z.literal('experiment'), experimentId: text(128) })
    .strict()
    .describe('One report experiment: the five receipts, comparison images, measurement and result.'),
  z
    .object({
      type: z.literal('pixelEvidence'),
      image: imageBinding,
      region,
      readings: rowsBinding.describe('The pixel values recorded for the region, one row per state.'),
      caption,
    })
    .strict(),
  z
    .object({
      type: z.literal('passGraph'),
      title,
      nodes: z
        .array(z.object({ id: text(64), label: text(80), cites: recordCite, group: text(64).optional() }).strict())
        .min(2)
        .max(LIMITS.graphNodes),
      edges: z
        .array(z.object({ from: text(64), to: text(64), cites: recordCite }).strict())
        .min(1)
        .max(LIMITS.graphEdges),
    })
    .strict()
    .describe('Passes and the resources between them; nodes sharing a group fold together when the graph is large.'),
  z
    .object({
      type: z.literal('resourceLifetime'),
      title,
      source: rowsBinding,
      event: columnKey.describe('The column holding each usage’s event id.'),
      lane: columnKey.describe('The column naming each usage’s row, such as the usage name.'),
      read: columnKey.optional().describe('A true / false / null column marking reads.'),
      write: columnKey.optional().describe('A true / false / null column marking writes.'),
    })
    .strict(),
  z
    .object({
      type: z.literal('gpuTiming'),
      title,
      source: z.discriminatedUnion('from', [
        z
          .object({
            from: z.literal('experiment'),
            experimentId: text(128),
            eventIds: z.array(z.number().int().nonnegative()).min(1).max(LIMITS.chartCategories).optional(),
          })
          .strict()
          .describe('A closed experiment’s frame times or per-draw durations across its phases.'),
        z
          .object({ from: z.literal('rows'), rows: rowsBinding, category: columnKey, duration: columnKey })
          .strict()
          .describe('Event durations in a tool result; the duration column (or the block) needs a time format.'),
      ]),
      format: format.optional(),
    })
    .strict()
    .describe('Always labelled: a gain measured in replay is not the project’s gain.'),
  z.object({ type: z.literal('shaderDiff'), title, before: textBinding, after: textBinding, caption }).strict(),
  z
    .object({
      type: z.literal('captureAlignment'),
      title,
      captures: z
        .array(z.object({ label: text(80), worldStateId: text(128) }).strict())
        .min(2)
        .max(LIMITS.alignmentCaptures),
      rows: z
        .array(
          z
            .object({
              axis: text(120),
              cells: z
                .array(
                  z
                    .object({ claimId: text(128) })
                    .strict()
                    .nullable(),
                )
                .max(LIMITS.alignmentCaptures),
            })
            .strict(),
        )
        .min(1)
        .max(LIMITS.alignmentRows),
    })
    .strict()
    .describe(
      'Captures side by side per axis; each cell’s claim must be about that column’s capture, null reads unknown.',
    ),
] as const;

const leafBlock = z.discriminatedUnion('type', [
  ...investigationBlocks,
  z.object({ type: z.literal('text'), markdown: imageFree(LIMITS.markdown) }).strict(),
  metricBlock,
  z
    .object({ type: z.literal('image'), image: imageBinding, caption: text(LIMITS.caption), region: region.optional() })
    .strict(),
  imageCompareBlock,
  chartBlock,
  z.object({ type: z.literal('table'), title, source: rowsBinding }).strict(),
  z
    .object({ type: z.literal('diagram'), title, mermaid: imageFree(LIMITS.mermaid) })
    .strict()
    .describe('A Mermaid sketch, always labelled as a schematic.'),
]);

const block = z.union([
  leafBlock,
  z
    .object({
      type: z.literal('columns'),
      columns: z.tuple([z.array(leafBlock).min(1), z.array(leafBlock).min(1)]),
    })
    .strict()
    .describe('Two columns side by side; columns do not nest and stack on narrow windows.'),
]);

const leadBlock = z.discriminatedUnion('type', [metricBlock, imageCompareBlock, chartBlock]);

const leafCount = (blocks: readonly VisualBlock[]) =>
  blocks.reduce((total, item) => total + (item.type === 'columns' ? item.columns.flat().length : 1), 0);

export const VisualReportSchema: ZodType<VisualReportRecord> = z
  .object({
    title,
    mission: z.enum(INVESTIGATION_MISSIONS),
    report: z
      .object({ artifactId: text(128), expectedHash: text(80) })
      .strict()
      .describe('The current ready report version; name it in the write’s sourceRefs as well.'),
    lead: z
      .array(leadBlock)
      .min(1)
      .max(LIMITS.lead)
      .describe('1–3 metric, imageCompare or chart blocks: the top of the report and the chat card.'),
    sections: z
      .array(z.object({ heading: text(120), blocks: z.array(block).min(1).max(LIMITS.blocksPerSection) }).strict())
      .max(LIMITS.sections),
  })
  .strict()
  .superRefine((record, context) => {
    const total = leafCount(record.lead) + record.sections.reduce((sum, section) => sum + leafCount(section.blocks), 0);
    if (total > LIMITS.blocks)
      context.addIssue({ code: 'custom', message: `a visual report holds at most ${LIMITS.blocks} blocks` });
  });
