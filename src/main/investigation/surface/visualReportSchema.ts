import { z, type ZodType } from 'zod';
import { SURFACE_LIMITS as LIMITS } from '@shared/types/surfaceSpec';
import { INVESTIGATION_MISSIONS } from '@shared/types/renderdocInvestigation';
import { surfaceSchema } from './surfaceSpecSchema';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';

/** The components a chat card can stand: a headline number, an image pair or a chart. */
const HIGHLIGHT_TYPES: ReadonlySet<string> = new Set(['stat', 'imageCompare', 'chart']);

export const VisualReportSchema: ZodType<VisualReportRecord> = z
  .object({
    title: z.string().trim().min(1).max(LIMITS.title),
    mission: z.enum(INVESTIGATION_MISSIONS),
    report: z
      .object({ artifactId: z.string().trim().min(1).max(128), expectedHash: z.string().trim().min(1).max(80) })
      .strict()
      .describe('The current ready report version; name it in the write’s sourceRefs as well.'),
    highlights: z
      .array(z.string())
      .min(1)
      .max(LIMITS.highlights)
      .optional()
      .describe('Ids of 1–3 stat, imageCompare or chart components that stand in the chat card, in this order.'),
    surface: surfaceSchema('canvas').describe(
      'The report as a component tree; see the surface-composition skill for the catalog and bindings.',
    ),
  })
  .strict()
  .superRefine((record, context) => {
    const types = new Map(record.surface.components.map((component) => [component.id, component.type]));
    const highlights = record.highlights ?? [];
    if (new Set(highlights).size !== highlights.length)
      context.addIssue({ code: 'custom', path: ['highlights'], message: 'a highlight is listed twice' });
    for (const id of highlights) {
      const type = types.get(id);
      if (!type || !HIGHLIGHT_TYPES.has(type))
        context.addIssue({
          code: 'custom',
          path: ['highlights'],
          message: `${id} is not a stat, imageCompare or chart component of the surface`,
        });
    }
  });
