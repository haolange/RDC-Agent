import { z, type ZodType } from 'zod';
import { MEASURED_PHASES } from '@shared/types/investigationFigures';
import { VALUE_FORMATS } from '@shared/types/presentationBlocks';
import { SURFACE_TONES } from '@shared/types/surface';
import { SURFACE_LIMITS as LIMITS, VALUE_OPS } from '@shared/types/surfaceSpec';
import { SAMPLE_STATS } from '@shared/utils/sampleStats';
import { surfaceTreeIssues } from './surfaceTree';
import type { SurfaceComponentType, SurfaceSpec } from '@shared/types/surfaceSpec';

/** The surfaces a model composes; the usage report is host-authored and has no model-facing schema. */
export type ComposedSurfaceKind = 'chat' | 'canvas';

const text = (max: number) => z.string().trim().min(1).max(max);
const title = text(LIMITS.title);
const caption = text(LIMITS.caption).optional();
const format = z.enum(VALUE_FORMATS);
const tone = z.enum(SURFACE_TONES);

/** Pictures travel only through image components, by the bytes the evidence cites; prose cannot embed one. */
const imageFree = (max: number) =>
  text(max).refine((value) => !value.includes('![') && !value.includes('session://'), {
    message: 'images go in image or imageCompare components; text and diagrams cannot reference one',
  });

const componentId = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/, 'a component id is lowercase letters, digits and hyphens, starting with a letter')
  .describe('The id other components lay this one out by.');

const children = z.array(componentId).min(1).max(LIMITS.children).describe('Component ids laid out in this order.');

const jsonPointer = z
  .string()
  .max(LIMITS.pointer)
  .regex(/^(\/.*)?$/, 'an RFC 6901 pointer starts with "/"')
  .describe(
    "RFC 6901 pointer into the tool result's JSON text; a GPU call's text is {result, receipt, ...}, so pointers start /result/.",
  );

const evidencePointer = {
  evidenceId: text(128).describe('EvidenceRecord.evidenceId inside the closure.'),
  artifact: text(512).describe("One of that Evidence record's artifactRefs URIs; its hash comes from the record."),
  pointer: jsonPointer,
};

const toolOutputPointer = {
  toolOutput: text(512).describe(
    "A session://tool-outputs/ URI of the session's own tool results; chat surfaces only, a report binds through Evidence.",
  ),
  pointer: jsonPointer,
  expectedHash: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/, 'a hash is sha256:<64 hex>')
    .optional()
    .describe('Pinned by main when the surface is written; leave it out.'),
};

/** A place in a tool result, through an Evidence record or straight into the session's tool results. */
const resultPointer = <Extra extends z.ZodRawShape>(extra: Extra) =>
  z.union([z.object({ ...evidencePointer, ...extra }).strict(), z.object({ ...toolOutputPointer, ...extra }).strict()]);

const measurementSource = z
  .object({
    from: z.literal('measurement'),
    experimentId: text(128),
    phase: z.enum(MEASURED_PHASES),
    stat: z.enum(SAMPLE_STATS),
    eventId: z.number().int().nonnegative().optional().describe('Narrows event durations or counters to one draw.'),
    metricId: text(128).optional().describe('Required for counter measurements: a metric_id of metric.sample.'),
  })
  .strict()
  .describe('One statistic of one phase of a closed experiment whose five receipts verify; the unit is the method’s.');

const evidenceSource = z
  .object({ from: z.literal('evidence'), ...evidencePointer })
  .strict()
  .describe('A finite number at a pointer in a cited tool result.');

const toolOutputSource = z
  .object({ from: z.literal('toolOutput'), ...toolOutputPointer })
  .strict()
  .describe("A finite number at a pointer in one of the session's tool results.");

const valueSource = z.discriminatedUnion('from', [measurementSource, evidenceSource, toolOutputSource]);

const valueExpr = z.union([
  valueSource,
  z
    .object({ op: z.enum(VALUE_OPS), a: valueSource, b: valueSource })
    .strict()
    .describe('delta = b − a, ratio = b / a, percentChange = (b − a) / |a|; derivations do not nest.'),
]);

const rowsBinding = resultPointer({
  columns: z
    .array(z.object({ key: text(64), label: text(80), format: format.optional() }).strict())
    .min(1)
    .max(LIMITS.tableColumns)
    .refine((columns) => new Set(columns.map((column) => column.key)).size === columns.length, {
      message: 'column keys must be distinct',
    }),
}).describe(
  'An array of objects at the pointer; each column key must occur in some row, rows without it show it empty.',
);

const imageBinding = z
  .object({ uri: text(512), expectedHash: text(80) })
  .strict()
  .describe('A receipted image the closure’s evidence or experiments cite, by its sha256.');

const region = z
  .object({
    x: z.number().nonnegative(),
    y: z.number().nonnegative(),
    width: z.number().positive(),
    height: z.number().positive(),
  })
  .strict()
  .describe('A rectangle in the image’s own pixels.');

const recordCite = z
  .union([z.object({ claimId: text(128) }).strict(), z.object({ evidenceId: text(128) }).strict()])
  .describe('A claim or evidence of the closure.');

const textBinding = resultPointer({}).describe('A string at a pointer in a tool result, such as shader source.');

const columnKey = text(64).describe('A key of source.columns.');
const columnLabels = z.array(text(80)).min(1).max(LIMITS.valueColumns);

const component = <Type extends SurfaceComponentType, Shape extends z.ZodRawShape>(
  type: Type,
  shape: Shape,
  describe?: string,
) => {
  const schema = z.object({ id: componentId, type: z.literal(type), ...shape }).strict();
  return describe ? schema.describe(describe) : schema;
};

const sameWidth = (rows: ReadonlyArray<{ cells: readonly unknown[] }>, columns: readonly unknown[]) =>
  rows.every((row) => row.cells.length === columns.length);

const LAYOUT = [
  component('stack', { children }, 'Children one under another.'),
  component('row', { children: children.max(3) }, 'Two or three children side by side; stacks on narrow windows.'),
  component('grid', { columns: z.union([z.literal(2), z.literal(3), z.literal(4)]), children }, 'Equal cells.'),
  component('card', { title: title.optional(), children }, 'A framed group.'),
  component(
    'tabs',
    {
      style: z.enum(['tabs', 'segmented']).optional().describe('segmented reads as a compact switch; default tabs.'),
      tabs: z
        .array(z.object({ label: text(60), child: componentId }).strict())
        .min(2)
        .max(LIMITS.tabs),
    },
    'One child at a time; the reader switches, nothing is stored.',
  ),
  component('collapsible', { title, open: z.boolean().optional(), children }, 'Folded detail; closed by default.'),
];

const textValue = z.object({ value: valueExpr, format: format.optional() }).strict();

const variable = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/u);
const scalar = z.number().min(-1e12).max(1e12);
const CONTENT = [
  component(
    'simulation',
    {
      title,
      controls: z
        .array(
          z.strictObject({
            name: variable,
            label: title,
            min: scalar,
            max: scalar,
            step: z.number().positive(),
            initial: scalar,
          }),
        )
        .min(1)
        .max(6),
      inputs: z.record(variable, valueExpr).optional(),
      series: z
        .array(z.strictObject({ label: title, expression: text(384), unit: text(24).optional() }))
        .min(1)
        .max(4),
    },
    'Local what-if model. Sweep the first control on the horizontal axis. Inputs bind measured values. Expressions use arithmetic, parentheses, min, max, abs, clamp, sqrt, log, exp, floor, ceil, round, sin, cos or pow.',
  ),

  component('heading', { text: title }),
  component(
    'text',
    {
      markdown: imageFree(LIMITS.markdown).describe('Narrative only; write each number as a {name} placeholder.'),
      values: z
        .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/), textValue)
        .optional()
        .describe('The value of each {name} in markdown; every placeholder has one and every value is used.'),
    },
    'Prose. Numbers come from values, never typed into the markdown.',
  ),
  component(
    'callout',
    { tone, title, body: imageFree(LIMITS.caption).optional(), claimId: text(128).optional() },
    'A highlighted statement; claimId adds that claim’s verification level as its badge.',
  ),
  component('badges', {
    items: z
      .array(z.object({ label: text(60), tone: tone.optional() }).strict())
      .min(1)
      .max(LIMITS.badges),
  }),
  component(
    'stat',
    {
      label: title,
      value: valueExpr,
      compareTo: valueExpr.optional().describe('Shown as compareTo → value.'),
      format: format.optional().describe('Must agree with a measurement’s unit; defaults to it, else number.'),
      caption,
    },
    'One headline number.',
  ),
  component('image', { image: imageBinding, caption: text(LIMITS.caption), region: region.optional() }),
  component('imageCompare', {
    title,
    before: imageBinding,
    after: imageBinding,
    diff: imageBinding.optional(),
    caption,
  }),
  component('chart', {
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
          metricId: text(128).optional().describe('The metric_id to chart; required for counter measurements.'),
        })
        .strict()
        .describe('The experiment’s measured phases as series (bar or line).'),
      z
        .object({ from: z.literal('rows'), rows: rowsBinding, category: text(64) })
        .strict()
        .describe('category names the label column; other columns are numeric series, or start then end (timeline).'),
    ]),
    format: format.optional(),
  }),
  component('table', { title, source: rowsBinding }),
  component(
    'valueTable',
    {
      title,
      columns: columnLabels,
      rows: z
        .array(z.object({ label: text(80), cells: z.array(valueExpr).min(1).max(LIMITS.valueColumns) }).strict())
        .min(1)
        .max(LIMITS.valueRows),
      format: format.optional(),
      baseline: z.number().int().nonnegative().optional().describe('The column other cells compare with.'),
    },
    'Rows × columns of bound values; a cell equal to its row’s baseline cell reads "unchanged".',
  ).refine((value) => sameWidth(value.rows, value.columns), { message: 'every row has one cell per column' }),
  component(
    'diagram',
    { title, mermaid: imageFree(LIMITS.mermaid) },
    'A Mermaid sketch, always labelled as a schematic.',
  ),
  component('actions', {
    items: z
      .array(
        z
          .object({
            label: text(60),
            action: z.discriminatedUnion('type', [
              z.object({ type: z.literal('ask'), prompt: text(400) }).strict(),
              z.object({ type: z.literal('exportDeveloperReport') }).strict(),
              z.object({ type: z.literal('openUsageReport') }).strict(),
            ]),
          })
          .strict(),
      )
      .min(1)
      .max(LIMITS.actions),
  }),
];

const INVESTIGATION = [
  component('claim', { claimId: text(128) }, 'One claim as recorded: statement, verification level, root cause.'),
  component(
    'experiment',
    { experimentId: text(128) },
    'One experiment: the five receipts, comparison images, measurement and result.',
  ),
  component('pixelEvidence', {
    image: imageBinding,
    region,
    readings: rowsBinding.describe('The pixel values recorded for the region, one row per state.'),
    caption,
  }),
  component(
    'passGraph',
    {
      title,
      nodes: z
        .array(z.object({ id: text(64), label: text(80), cites: recordCite, group: text(64).optional() }).strict())
        .min(2)
        .max(LIMITS.graphNodes),
      edges: z
        .array(z.object({ from: text(64), to: text(64), cites: recordCite }).strict())
        .min(1)
        .max(LIMITS.graphEdges),
    },
    'Passes and the resources between them; an observed cite draws solid, anything else dashed.',
  ),
  component('resourceLifetime', {
    title,
    source: rowsBinding,
    event: columnKey.describe('The column holding each usage’s event id.'),
    lane: columnKey.describe('The column naming each usage’s row, such as the usage name.'),
    read: columnKey.optional().describe('A true / false / null column marking reads.'),
    write: columnKey.optional().describe('A true / false / null column marking writes.'),
  }),
  component(
    'gpuTiming',
    {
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
          .describe('Event durations in a tool result; the duration column (or the component) needs a time format.'),
      ]),
      format: format.optional(),
    },
    'Always labelled: a gain measured in replay is not the project’s gain.',
  ),
  component('shaderDiff', { title, before: textBinding, after: textBinding, caption }),
  component(
    'captureAlignment',
    {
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
    },
    'Captures side by side per axis; each cell’s claim must be about that column’s capture, null reads unknown.',
  ),
  component(
    'pixelSamples',
    {
      title,
      columns: columnLabels.describe('The states compared, such as baseline and variant.'),
      rows: z
        .array(
          z
            .object({
              label: text(80),
              cells: z.array(resultPointer({})).min(1).max(LIMITS.valueColumns),
            })
            .strict(),
        )
        .min(1)
        .max(LIMITS.valueRows),
    },
    'Colour readings per sample point and state; each pointer names an [r, g, b] or [r, g, b, a] array.',
  ).refine((value) => sameWidth(value.rows, value.columns), { message: 'every row has one cell per column' }),
  component(
    'evidenceChain',
    { title, items: z.array(recordCite).min(2).max(LIMITS.chainItems) },
    'The claims and evidence a conclusion rests on, in reading order.',
  ),
];

const ALL = [...LAYOUT, ...CONTENT, ...INVESTIGATION];

const typeOf = (schema: (typeof ALL)[number]): SurfaceComponentType => schema.shape.type.value;

/** The component types a surface of this kind may hold. */
export function surfaceComponentTypes(_kind: ComposedSurfaceKind): SurfaceComponentType[] {
  return ALL.map(typeOf);
}

function componentSchema(kind: ComposedSurfaceKind) {
  const allowed = new Set(surfaceComponentTypes(kind));
  const options = ALL.filter((schema) => allowed.has(typeOf(schema)));
  return z.discriminatedUnion('type', options as [(typeof options)[number], ...typeof options], {
    error: () => `a ${kind} surface holds these component types: ${[...allowed].join(', ')}`,
  });
}

/**
 * A surface spec of one kind: the component catalog its allowlist admits, its size limits, and a tree that every
 * component belongs to exactly once. Every problem is reported in one pass.
 */
export function surfaceSchema(kind: ComposedSurfaceKind): ZodType<SurfaceSpec> {
  const schema: ZodType<SurfaceSpec> = z
    .object({
      root: componentId.describe('The id of the component the surface starts from.'),
      components: z
        .array(componentSchema(kind))
        .min(1)
        .max(LIMITS.components[kind])
        .describe('Every component once, in any order; layout components name their children by id.'),
    })
    .strict()
    .superRefine((spec, context) => {
      for (const node of spec.components) {
        if (node.type !== 'simulation') continue;
        const names = new Set(Object.keys(node.inputs ?? {}));
        if (names.size > 12) context.addIssue({ code: 'custom', message: 'at most 12 simulation inputs' });
        for (const c of node.controls) {
          if (
            names.has(c.name) ||
            c.min >= c.max ||
            c.initial < c.min ||
            c.initial > c.max ||
            c.step > c.max - c.min ||
            (c.max - c.min) / c.step > 100000
          )
            context.addIssue({ code: 'custom', message: 'invalid or duplicate control ' + c.name });
          names.add(c.name);
        }
      }
      for (const message of surfaceTreeIssues(spec, LIMITS.depth[kind])) context.addIssue({ code: 'custom', message });
    });
  return schema;
}
