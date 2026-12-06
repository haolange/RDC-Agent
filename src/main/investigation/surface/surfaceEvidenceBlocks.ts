import { BindingError, selectPointer } from './evidencePointer';
import { closureClaim, closureEvidence } from './bindingClosure';
import { pointedDocument } from './surfaceValues';
import type { EvidenceChainItem, PixelSample } from '@shared/types/investigationVisualReport';
import type { EvidencePointer, InvestigationBlock } from '@shared/types/surfaceSpec';
import type { BindingClosure } from './bindingClosure';
import type { ResolvedBlock } from './surfaceInvestigationBlocks';

type BlockOf<T extends InvestigationBlock['type']> = Extract<InvestigationBlock, { type: T }>;

/** An [r, g, b] or [r, g, b, a] array of finite channel values at a pointer in a cited tool result. */
function colourAt(closure: BindingClosure, binding: EvidencePointer): PixelSample['rgba'] {
  const value = selectPointer(pointedDocument(closure, binding), binding.pointer);
  const channels = Array.isArray(value) ? (value as unknown[]) : [];
  if (
    (channels.length !== 3 && channels.length !== 4) ||
    !channels.every((channel) => typeof channel === 'number' && Number.isFinite(channel))
  )
    throw new BindingError(`${binding.pointer} is not an [r, g, b] or [r, g, b, a] array of numbers`);
  const [r, g, b, a] = channels as number[];
  return [r!, g!, b!, a ?? null];
}

const sameColour = (left: PixelSample['rgba'], right: PixelSample['rgba']) =>
  left.every((channel, index) => channel === right[index]);

/** Colour readings per sample point; a reading equal to the first one of its row is marked unchanged. */
export function pixelSamples(closure: BindingClosure, block: BlockOf<'pixelSamples'>): ResolvedBlock {
  let unchanged = 0;
  const rows = block.rows.map((row) => {
    const colours = row.cells.map((cell) => colourAt(closure, cell));
    return {
      label: row.label,
      cells: colours.map((rgba, index) => {
        const same = index > 0 && sameColour(rgba, colours[0]!);
        if (same) unchanged += 1;
        return { rgba, unchanged: same };
      }),
    };
  });
  return {
    view: { type: 'pixelSamples', title: block.title, columns: block.columns, rows },
    echo: {
      label: block.title,
      value: `${rows.length} points × ${block.columns.length} states, ${unchanged} unchanged`,
      source: [...new Set(block.rows.flatMap((row) => row.cells.map((cell) => cell.evidenceId)))].join(', '),
    },
  };
}

/** The cited claims and evidence as recorded; a record outside the closure leaves the chain unreadable. */
export function evidenceChain(closure: BindingClosure, block: BlockOf<'evidenceChain'>): ResolvedBlock {
  const items = block.items.map((cite): EvidenceChainItem => {
    if ('claimId' in cite) {
      const claim = closureClaim(closure, cite.claimId);
      return { kind: 'claim', claimId: claim.claimId, statement: claim.statement, verification: claim.verification };
    }
    const evidence = closureEvidence(closure, cite.evidenceId);
    return {
      kind: 'evidence',
      evidenceId: evidence.evidenceId,
      summary: evidence.summary,
      epistemic: evidence.epistemicStatus,
    };
  });
  return {
    view: { type: 'evidenceChain', title: block.title, items },
    echo: {
      label: block.title,
      value: `${items.length} links`,
      source: items.map((item) => (item.kind === 'claim' ? item.claimId : item.evidenceId)).join(' → '),
    },
  };
}
