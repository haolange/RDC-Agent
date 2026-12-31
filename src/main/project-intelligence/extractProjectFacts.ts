/**
 * Lightweight fact extraction with regular expressions. It reads comments out and then matches single declarations; it
 * does not preprocess, resolve macros or parse. What a pattern does not see stays unknown: absence of a fact is not
 * evidence that the file lacks it.
 */

import { buildSystemOf, SHADER_EXTENSION_PATTERN } from './classifyProjectFile';
import type { ProjectFileKind, ProjectSymbol, ProjectSymbolType } from './projectIndexSchema';

const MAX_NAME_CHARS = 128;
/** Longer lines are generated or minified text; matching them line by line is not worth their cost. */
const MAX_LINE_CHARS = 1000;

class SymbolList {
  readonly symbols: ProjectSymbol[] = [];
  private readonly seen = new Set<string>();
  capped = false;

  constructor(private readonly limit: number) {}

  add(type: ProjectSymbolType, name: string | undefined, line: number): void {
    const trimmed = name?.trim().slice(0, MAX_NAME_CHARS);
    const key = `${type}\0${trimmed}`;
    if (!trimmed || this.seen.has(key)) return;
    if (this.symbols.length >= this.limit) {
      this.capped = true;
      return;
    }
    this.seen.add(key);
    this.symbols.push({ type, name: trimmed, line });
  }
}

/** Blank out comments and keep every newline, so offsets and line numbers still point into the file. */
function withoutComments(text: string): string {
  return text.replace(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\n]|\\.)*"/g, (match) =>
    match.startsWith('"') ? match : match.replace(/[^\n]/g, ' '),
  );
}

function lineAt(text: string): (offset: number) => number {
  const starts = [0];
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) starts.push(index + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}

interface LinePattern {
  type: ProjectSymbolType;
  pattern: RegExp;
}

const RESOURCE_TYPES =
  '(?:RW|RasterizerOrdered)?(?:Texture(?:1D|2D|3D|Cube)(?:MS)?(?:Array)?|Buffer|StructuredBuffer|ByteAddressBuffer|' +
  'ConstantBuffer|AppendStructuredBuffer|ConsumeStructuredBuffer)|RaytracingAccelerationStructure|' +
  'Sampler(?:Comparison)?State|sampler(?:1D|2D|3D|CUBE)';

const SHADER_LINE_PATTERNS: readonly LinePattern[] = [
  { type: 'include', pattern: /^[ \t]*#[ \t]*(?:include|include_with_pragmas)[ \t]+["<]([^">\n]+)[">]/ },
  {
    type: 'entry',
    pattern: /^[ \t]*#[ \t]*pragma[ \t]+(?:vertex|fragment|geometry|hull|domain|kernel|surface)[ \t]+(\w+)/,
  },
  {
    type: 'resource',
    pattern: new RegExp(
      `^[ \\t]*(?:(?:uniform|globallycoherent)[ \\t]+)?(?:${RESOURCE_TYPES})(?:[ \\t]*<[^;{}()]{0,80}>)?[ \\t]+([A-Za-z_]\\w*)`,
    ),
  },
  { type: 'resource', pattern: /^[ \t]*(?:cbuffer|tbuffer)[ \t]+(\w+)/ },
  { type: 'resource', pattern: /^[ \t]*CBUFFER_START\((\w+)\)/ },
  { type: 'resource', pattern: /^[ \t]*(?:TEXTURE\w*|SAMPLER(?:_CMP)?|RW_TEXTURE\w*)\((\w+)/ },
  {
    type: 'resource',
    pattern:
      /^[ \t]*(?:layout[ \t]*\([^)\n]*\)[ \t]*)?(?:(?:uniform|buffer|readonly|writeonly|restrict|coherent)[ \t]+)+(?:(?:highp|mediump|lowp)[ \t]+)?(?:\w+[ \t]+)?(\w+)[ \t]*(?:\[[^\]\n]*\])?[ \t]*(?:;|\{|$)/,
  },
  { type: 'resource', pattern: /(\w+)[ \t]*\[\[[ \t]*(?:texture|buffer|sampler)[ \t]*\(/ },
  { type: 'shader-name', pattern: /^[ \t]*Shader[ \t]+"([^"\n]+)"/ },
  { type: 'pass', pattern: /^[ \t]*Name[ \t]+"([^"\n]+)"/ },
];

const STAGE_ATTRIBUTE = /^[ \t]*\[[ \t]*(?:shader[ \t]*\(|numthreads\b)/;
const METAL_ENTRY = /^[ \t]*(?:vertex|fragment|kernel)[ \t]+[\w<>]+[ \t]+(\w+)[ \t]*\(/;
const FUNCTION =
  /^[ \t]*(?:(?:static|inline|precise)[ \t]+){0,3}([A-Za-z_]\w*)(?:<[^<>\n]{0,60}>)?[ \t]+([A-Za-z_]\w*)[ \t]*\(/;
/** A declaration that ends before any body opens. */
const PROTOTYPE = /\)[^{]*;/;
const NOT_A_RETURN_TYPE = new Set(['return', 'else', 'new', 'case', 'goto', 'throw', 'define']);

function extractShader(text: string, symbols: SymbolList): void {
  let marked = false;
  let depth = 0;
  for (const [index, line] of withoutComments(text).split('\n').entries()) {
    if (line.length > MAX_LINE_CHARS) continue;
    const number = index + 1;
    for (const { type, pattern } of SHADER_LINE_PATTERNS) symbols.add(type, pattern.exec(line)?.[1], number);
    const metal = METAL_ENTRY.exec(line)?.[1];
    symbols.add('entry', metal, number);
    marked ||= STAGE_ATTRIBUTE.test(line);
    const match = FUNCTION.exec(line);
    // Unity and FX files nest their programs in blocks, so only brace depth above those blocks is a function body.
    if (match && !metal && depth <= 3 && !NOT_A_RETURN_TYPE.has(match[1]!) && !PROTOTYPE.test(line)) {
      symbols.add(marked || match[2] === 'main' ? 'entry' : 'function', match[2], number);
      marked = false;
    }
    for (const character of line) depth += character === '{' ? 1 : character === '}' ? -1 : 0;
  }
}

/** Calls and macros that open a named GPU region; the name is their first string literal. */
const LABEL_CALLS = new RegExp(
  '\\b(?:vkCmdBeginDebugUtilsLabelEXT|vkCmdDebugMarkerBeginEXT|pLabelName|pMarkerName|PIXBeginEvent|PIXScopedEvent|' +
    'PIXSetMarker|BeginEvent|SetMarker|PushDebugGroup|pushDebugGroup|glPushDebugGroup|glPushDebugGroupKHR|' +
    'glPushGroupMarkerEXT|RDG_EVENT_NAME|SCOPED_DRAW_EVENTF?|SCOPED_GPU_EVENTF?|RHI_BREADCRUMB_EVENTF?|' +
    'ProfilingSampler|ProfilingScope|BeginSample|GPU_MARKER|GPU_SCOPE|SCOPED_GPU_MARKER)\\b',
  'g',
);
const LABEL_STRING = /^[^;{}"]{0,200}"((?:[^"\\\n]|\\.){1,128})"/;
/** Unreal draw events take the name as a bare identifier: SCOPED_DRAW_EVENT(RHICmdList, BasePass). */
const BARE_EVENT = /^\w*[ \t]*\([ \t]*[\w.>-]+[ \t]*,[ \t]*([A-Za-z_]\w*)[ \t]*[,)]/;
const SHADER_REFERENCE = new RegExp(`"([^"\\n]{1,200}\\.(?:${SHADER_EXTENSION_PATTERN})(?:\\.spv)?)"`, 'gi');

function extractSource(text: string, symbols: SymbolList): void {
  const code = withoutComments(text);
  const line = lineAt(code);
  for (const match of code.matchAll(LABEL_CALLS)) {
    const after = code.slice(match.index + match[0].length, match.index + match[0].length + 400);
    const bare = match[0].startsWith('SCOPED_') ? BARE_EVENT.exec(match[0] + after)?.[1] : undefined;
    symbols.add('label', bare ?? LABEL_STRING.exec(after)?.[1], line(match.index));
  }
  for (const match of code.matchAll(SHADER_REFERENCE)) symbols.add('shader-ref', match[1], line(match.index));
}

function extractDocument(text: string, symbols: SymbolList): void {
  let fenced = false;
  let titled = false;
  for (const [index, line] of text.split('\n').entries()) {
    if (/^[ \t]*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || line.length > MAX_LINE_CHARS) continue;
    const frontmatter = index < 20 ? /^(?:title|name):[ \t]*["']?(.+?)["']?[ \t]*$/.exec(line)?.[1] : undefined;
    const heading = /^(#{1,3})[ \t]+(.+?)[ \t#]*$/.exec(line);
    const title = !titled ? (frontmatter ?? (heading?.[1] === '#' ? heading[2] : undefined)) : undefined;
    if (title) {
      symbols.add('title', title, index + 1);
      titled = true;
    } else if (heading) symbols.add('heading', heading[2], index + 1);
  }
}

export function extractProjectFacts(
  kind: ProjectFileKind,
  relativePath: string,
  text: string,
  limit: number,
): { symbols: ProjectSymbol[]; capped: boolean } {
  const list = new SymbolList(limit);
  if (kind === 'shader') extractShader(text, list);
  else if (kind === 'source') extractSource(text, list);
  else if (kind === 'doc' || kind === 'skill') extractDocument(text, list);
  else {
    list.add('build', buildSystemOf(relativePath.slice(relativePath.lastIndexOf('/') + 1)) ?? undefined, 1);
    if (relativePath.endsWith('.cs')) extractSource(text, list);
  }
  return { symbols: list.symbols, capped: list.capped };
}
