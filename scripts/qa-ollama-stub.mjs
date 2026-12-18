#!/usr/bin/env node
// Browser QA wire stub: a deterministic, local Ollama-compatible endpoint so a disposable QA instance can
// connect the built-in "Ollama" provider and walk the real Composer, transcript and Work Process without
// credentials or a model. It is QA tooling only (never packaged) and serves just what the product's
// Ollama adapter and discovery call:
//   GET  /api/tags   three installed models, so model lists and pickers show real variety
//   POST /api/show   each model's capabilities (tools, thinking, vision) and trained context length
//   POST /api/chat   NDJSON stream. The capability probe's `capability_check` is answered with a structured
//                    call. An agent turn follows a scenario chosen by a keyword in the latest user message:
//     (default)  thinking → one `glob` call → streamed answer
//     qa:loops   thinking → task_create → commentary + glob → start two Tasks → complete, cancel and block → answer
//     qa:ask     a two-question ask_user batch → answers submitted through Composer → final reply
//     qa:long    fifty model steps of six parallel `glob` / `grep` / `read_file` calls (300 actions) with commentary
//                and thinking every few steps, then a long Markdown answer — the scale of a real investigation
//     qa:plan    (Mission agents) thinking → plan_artifact; the plan gate then pauses the turn. A rejection with
//                feedback returns in the same turn, and the stub submits the next revision with one more step
//     qa:partial  like qa:plan, but the approved execution reports a partial result: two checks, then
//                turn_complete(partial); the closing review sends it back with one more check to run, the stub runs
//                it and declares again, the review accepts, and one reply with a table follows
//     qa:partial-skip  like qa:partial, but after the rejection the stub first writes a premature reply; the runtime
//                sends it back (it shows folded as an unpublished reply), then the flow continues as above
//     qa:markdown an answer exercising the Markdown renderer: headings, callout, table, titled and long code, Mermaid,
//                footnote, a project image (docs/frame.png, written by the walkthrough) and a project document link
//     qa:subagent thinking → tool_search loads `subagent` → one waited delegation to Verifier → answer; the child
//                 (recognised by the delegated task text) declares a completed result through turn_complete
//     qa:report   (a vision model, project images docs/before.png and docs/after.png) read_image both → tool_search
//                 loads investigation_write → a draft WorldState, ready Evidence citing both reads, a ready observed
//                 Claim, a draft Experiment comparing the two images, a ready Report → an answer whose closing
//                 paragraph is the report's link, so the transcript shows the result card
//     visual report  the result card's fixed "create a visual report" message (any language) → tool_search → one
//                 ready visual_report bound to the linked report: an image comparison (the card's highlight), a
//                 callout carrying the claim's level, tabs with the claim, prose, badges and a schematic, and an ask
//                 and an export action → a short answer
//     qa:ui       (after qa:report, same session) runtime_context, then present_ui with a chat surface: the image
//                 comparison, a callout carrying the claim's level, this turn's context bound to the runtime_context
//                 result, the evidence chain folded away, and ask / usage report actions → an answer whose middle
//                 paragraph is the surface link, so the surface appears while the answer still streams
//     qa:distill  (after qa:report, same session) tool_search loads `subagent` → one waited delegation to Researcher
//                 with $knowledge-distillation on qa:report's claim; the child lists the claim, writes one ready
//                 knowledge_proposal citing it and declares → present_ui with the 「创建知识候选」 ask carrying the
//                 proposal link → an answer around the surface link
//     $knowledge-candidate  the ask's message: tool_search loads knowledge_candidate_create, which creates the
//                 Candidate from the linked proposal → a short answer pointing to Knowledge Center
//   An approved plan's execution turn (default scenario with `turn_complete` offered) declares an honest
//   blocked outcome after its `glob`: the workspace has no capture, so the frozen goal cannot finish here.
//   Runtime follow-up prompts ("# Incomplete Approved Obligation", "# Closing Review Pending") continue
//   the scripted turn instead of restarting it.
//   A closing review (a request with no tools whose rules open with CLOSING_REVIEW_MARKER) is answered with a strict
//   verdict: the first partial declaration of a turn is sent back with one check to run; every other is accepted.
// Usage: node scripts/qa-ollama-stub.mjs [port]   (default 11434); then connect Settings › Ollama with
// its default Base URL (or http://127.0.0.1:<port>/v1).
import http from 'node:http';

const port = Number(process.argv[2] ?? 11434);
const MODEL = 'qa-stub:4b';
const MODELS = [
  { name: MODEL, capabilities: ['completion', 'tools', 'thinking'], contextLength: 32768 },
  { name: 'qa-vision:12b', capabilities: ['completion', 'tools', 'vision'], contextLength: 131072 },
  { name: 'qa-coder:32b', capabilities: ['completion', 'tools', 'thinking'], contextLength: 262144 },
];
const CHUNK_DELAY_MS = 120;

const THINKING = ['先确认工作区里有哪些文件，', '再决定从哪里开始看。'];
const ANSWER = [
  '我列出了工作区的文件。',
  '\n\n这是 QA 协议桩的固定回复：',
  '它验证流式推理、一次工具调用与最终答复在界面上的顺序与折叠。',
];
const LONG_ANSWER = [
  '## 结论\n\n工作区只有一个 capture，五轮列举结果一致。\n\n',
  ...Array.from(
    { length: 24 },
    (_, index) => `- 第 ${index + 1} 项检查：列举结果与上一轮一致，没有新增或缺失的文件。\n`,
  ),
  '\n```text\nvkcube_lavapipe.rdc\n```\n\n',
  '## 下一步\n\n导入这个 capture 后再读取事件树与管线状态。\n',
];
const MARKDOWN_ANSWER = [
  '# 排版样例\n\n这一帧的结论先写在最前面[^1]。\n\n',
  '## 关键发现\n\n### 着色阶段\n\n#### 细节\n\n正文段落使用阅读字号，`inline code` 保持等宽。\n\n',
  '> [!WARNING]\n> 修改着色器前先备份 capture。\n\n',
  '| Pass | 耗时 | 结论 |\n| --- | --- | --- |\n',
  ...Array.from({ length: 12 }, (_, index) => `| Pass ${index + 1} | ${((index + 1) * 0.4).toFixed(1)} ms | 正常 |\n`),
  '\n```hlsl:shaders/lighting.hlsl\nfloat4 main(float4 pos : SV_Position) : SV_Target\n{\n    return saturate(float4(pos.xy / 512.0, 0.5, 1.0));\n}\n```\n\n',
  '```diff\n- float exposure = 1.0;\n+ float exposure = 0.8;\n```\n\n',
  `\`\`\`ts\n${Array.from({ length: 36 }, (_, index) => `const pass${index} = measure(${index});`).join('\n')}\n\`\`\`\n\n`,
  '```mermaid\ngraph LR\n  A[Capture] --> B[Replay]\n  B --> C[Compare]\n```\n\n',
  '![修复前的这一帧](docs/frame.png)\n\n',
  '逐条记录见[调查笔记](docs/notes.md)。\n\n',
  '[^1]: 结论来自同一 capture 的两次回放。\n',
];
const PLAN_STEPS = [
  '列出事件树并确认唯一的 draw 调用',
  '读取该调用的管线状态',
  '用三句话总结这一帧画了什么',
  '对照参考帧复核输出颜色',
  '记录无法确认的部分和恢复条件',
];
/** Revision N of the scripted plan: each revision adds one step, so the CoT card visibly changes. */
const planRevision = (revision) => {
  const steps = PLAN_STEPS.slice(0, Math.min(PLAN_STEPS.length, 2 + revision));
  return {
    title: '定位 vkcube 帧的唯一 draw 调用',
    summary: steps,
    content: `## 目标\n\n确认这一帧只有一次 draw 调用，并说明它画了什么。\n\n## 步骤\n\n${steps.map((item, index) => `${index + 1}. ${item}。`).join('\n')}\n\n## 完成标准\n\n每一步都有回放证据；无法确认的部分单独列出。\n`,
    requiredOutputs: [{ key: 'draw_summary', kind: 'text', description: '这一帧唯一的 draw 调用画了什么' }],
  };
};
const DELEGATION = {
  profile: 'verifier',
  mode: 'wait',
  goal: '核对工作区里是否已有可回放的 capture',
  task: '列出工作区文件，确认有没有 .rdc capture，并说明下一步。',
  scope: '只读工作区文件',
  acceptedFacts: [],
  hypotheses: [],
  challengeRefs: [],
  negativePaths: [],
  inputArtifactRefs: [],
  outputRequirements: '一句话结论',
  stopConditions: ['列完文件即停止'],
  requiredSkillIds: [],
};
const BLOCKED_COMPLETION = {
  disposition: 'blocked',
  result: {
    summary: '工作区里没有 capture，无法定位 draw 调用。',
    outputs: {},
    counterevidence: [],
    unresolved: [
      {
        gap: '定位唯一的 draw 调用并读取管线状态',
        attempted: '列出了工作区文件，没有找到 capture。',
        blocker: 'external',
        resumeWhen: '导入 capture 后',
      },
    ],
    scope: '只读核对工作区文件',
    sideEffects: [],
    recoveryState: [],
  },
};

const PARTIAL_COMPLETION = {
  disposition: 'partial',
  result: {
    summary: '工作区里的文件已核对；没有 capture，draw 调用和管线状态无法确认。',
    outputs: {},
    counterevidence: [],
    unresolved: [
      {
        gap: '定位唯一的 draw 调用',
        attempted: '列出了工作区文件和 docs 目录，没有找到 .rdc。',
        blocker: 'external',
        resumeWhen: '导入 capture 后',
      },
      {
        gap: '读取 draw 调用的管线状态',
        attempted: '依赖上一项，尚未开始。',
        blocker: 'external',
        resumeWhen: '定位到 draw 调用后',
      },
    ],
    scope: '只读核对工作区文件',
    sideEffects: [],
    recoveryState: [],
  },
};
const PARTIAL_ANSWER = [
  '## 结论\n\n工作区里没有 capture，这一帧的 draw 调用还无法定位。[Unresolved]\n\n',
  '| 检查 | 结果 |\n| --- | --- |\n| 工作区文件 | 只有 docs/frame.png |\n| capture | 未找到 |\n| 管线状态 | 未开始 |\n\n',
  '## 恢复条件\n\n导入 capture 后，从事件树开始继续。\n',
];

const CHILD_COMPLETION = {
  disposition: 'completed',
  result: {
    summary: '工作区里没有 .rdc capture，需要先导入。',
    outputs: {},
    counterevidence: [],
    unresolved: [],
    scope: '只读核对工作区文件',
    sideEffects: [],
    recoveryState: [],
  },
};

const CHILD_DELAY_MS = 4000;

const DISTILL_DELEGATION = {
  profile: 'researcher',
  mode: 'wait',
  goal: '把这次调查里可复用的知识整理成提炼建议',
  task: '按 $knowledge-distillation 提炼这次调查里可复用的检查方法，写一份知识提炼建议并交回它的链接。',
  scope: '只读这次调查的记录',
  acceptedFacts: [],
  hypotheses: [],
  challengeRefs: [],
  negativePaths: [],
  inputArtifactRefs: [],
  subjectIds: ['claim-qa'],
  outputRequirements: '知识提炼建议的记录链接；没有可提炼的内容时写“无提炼”',
  stopConditions: ['写完提炼建议即停止'],
  requiredSkillIds: ['knowledge-distillation'],
};
const PROPOSAL_LINK = /提炼建议 (session:\/\/investigation\/records\/([^\s)#"]+)\.json#(sha256:[0-9a-f]{64}))/;
/** The 「创建知识候选」 ask names the method; its prompt carries the proposal's record link. */
const CANDIDATE_REQUEST = /\$knowledge-candidate/;

/** The result card's fixed request for a visual report, in either interface language. */
const VISUAL_REPORT_REQUEST = /生成视觉报告|Create a visual report/;
const RECORD_LINK = /session:\/\/investigation\/records\/([^\s)#]+)\.json#(sha256:[0-9a-f]{64})/;
const QA_MISSION = 'analyzer';

/** The tool-result receipts and image references a read returned, in reading order. */
function imageReads(results) {
  return results.flatMap((result) => {
    const receipt = result.match(/^(?:Evidence )?ref: (session:\/\/tool-outputs\/\S+\.json)\nhash: ([0-9a-f]{64})$/m);
    const image = result.match(/(session:\/\/tool-outputs\/\S*?image-[0-9a-f]{64}\.\w+)\nsha256:([0-9a-f]{64})/);
    return receipt && image
      ? [
          {
            receipt: { uri: receipt[1], expectedHash: `sha256:${receipt[2]}` },
            image: { uri: image[1], expectedHash: `sha256:${image[2]}` },
          },
        ]
      : [];
  });
}

/** Records this turn wrote, by kind: the artifact id and content hash investigation_write answered with. */
function writtenRecords(results) {
  const written = {};
  for (const result of results) {
    const match = result.match(/^(\S+)\t(\w+)\t(?:draft|ready)\t(sha256:[0-9a-f]{64})/);
    if (match) written[match[2]] = { artifactId: match[1], expectedHash: match[3] };
  }
  return written;
}

const writeCall = (kind, title, record, extras = {}) => [
  'investigation_write',
  { kind, mission: QA_MISSION, title, summary: title, record, ...extras },
];

function reportRecords(reads, written) {
  const [before, after] = reads;
  if (!written.world_state)
    return writeCall('world_state', '改动前后的画面', {
      worldStateId: 'ws-qa',
      kind: 'baseline',
      captureRef: 'docs/before.png',
      replay: { adapter: 'none', driver: 'none', device: 'local' },
      shaderReplacement: null,
      patchStack: [],
      focus: { event: 'EID 1' },
      benchmark: { status: 'not_measured', reason: '协议桩只读取了两张图片，没有回放。' },
      validity: 'valid',
    });
  if (!written.evidence)
    return writeCall(
      'evidence',
      '改动前后两张画面',
      {
        evidenceId: 'ev-qa',
        mission: QA_MISSION,
        observationKind: 'image_compare',
        summary: '读取了改动前后的两张画面。',
        epistemicStatus: 'observed',
        worldStateId: 'ws-qa',
        source: { kind: 'tool', name: 'read_image', parameterFingerprint: 'docs/before.png docs/after.png' },
        artifactRefs: [before.receipt, before.image, after.receipt, after.image],
        claimIds: [],
        strength: 'strong',
        stale: false,
      },
      { status: 'ready', sourceRefs: [written.world_state] },
    );
  if (!written.claim)
    return writeCall(
      'claim',
      '改动后画面整体变亮',
      {
        claimId: 'claim-qa',
        claimKind: 'observed_fact',
        statement: '改动后画面整体变亮，左侧暗部的蓝色明显加深。',
        epistemic: 'observed',
        confidence: 'exact',
        verification: 'observed',
        worldStateId: 'ws-qa',
        experimentId: null,
        declaresCounterfactual: false,
        evidenceIds: ['ev-qa'],
        scope: { capture: 'docs/before.png' },
        projectionKind: null,
        compactProvenance: null,
      },
      { status: 'ready', sourceRefs: [written.evidence] },
    );
  if (!written.experiment)
    return writeCall('experiment', '替换像素着色器前后', {
      experimentId: 'exp-qa',
      hypothesisClaimId: 'claim-qa',
      intervention: { type: 'shader_replace', payload: { shader: 'frame.ps' } },
      baselineWorldStateId: 'ws-qa',
      variantWorldStateId: 'ws-qa',
      restoredWorldStateId: 'ws-qa',
      controlledVariables: ['resolution'],
      changedVariables: ['pixel-shader'],
      metrics: [{ name: 'present', kind: 'visual' }],
      protocol: { kind: 'A-B-A', warmup: 0, noiseThreshold: 0 },
      visualValidation: { before: before.image.uri, after: after.image.uri },
      rollback: { executed: false, baselineRestored: false, verifyEvidenceIds: ['ev-qa'] },
      status: 'designed',
    });
  if (!written.report) {
    const ids = [written.world_state, written.evidence, written.claim, written.experiment].map((ref) => ref.artifactId);
    return writeCall(
      'report',
      '这一帧改动前后的画面',
      {
        title: '这一帧改动前后的画面',
        mission: QA_MISSION,
        summary: '改动后画面整体变亮。',
        claimIds: ['claim-qa'],
        evidenceIds: ['ev-qa'],
        experimentIds: ['exp-qa'],
        reportContract: {
          conclusion: '[Observed] 改动后画面整体变亮，左侧暗部的蓝色明显加深。',
          evidence: '改动前后各读取一张画面，两张图都有工具回执。',
          verification: '只核对了两张画面本身，没有回放或实测。',
          limitations: '协议桩没有 capture，实验只有设计、没有执行。',
          status: 'Complete',
          links: `Linked investigation artifacts: ${ids.join(', ')}.`,
          artifactIds: ids,
          candidateStatus: 'none',
        },
      },
      { status: 'ready', sourceRefs: [written.claim, written.experiment] },
    );
  }
  return null;
}

/** qa:report: read both images, load the record tools, write the records one by one, then answer with the link. */
function reportScenario(state, tools) {
  const reads = imageReads(state.toolResults);
  if (state.step === 0 && tools.has('read_image'))
    return [
      ...thinking(['先读改动前后的两张画面，', '再把看到的写成调查记录。']),
      toolCalls([
        ['read_image', { path: 'docs/before.png' }],
        ['read_image', { path: 'docs/after.png' }],
      ]),
    ];
  if (!tools.has('investigation_write') && tools.has('tool_search'))
    return [toolCalls([['tool_search', { query: 'investigation_write' }]])];
  if (reads.length < 2) return text([`两张画面没有读成：${state.toolResults.at(-1) ?? '没有可用的工具。'}`]);
  const written = writtenRecords(state.toolResults);
  const next = tools.has('investigation_write') ? reportRecords(reads, written) : null;
  if (next) return [toolCalls([next])];
  if (!written.report) return text([`调查记录没有写成：${state.toolResults.at(-1) ?? '没有可用的工具。'}`]);
  const { artifactId, expectedHash } = written.report;
  return text([
    '改动后画面整体变亮，左侧暗部的蓝色明显加深。',
    '\n\n两张画面都有工具回执，结论只依据画面本身。',
    `\n\n[这一帧改动前后的画面](session://investigation/records/${artifactId}.json#${expectedHash})\n`,
  ]);
}

/** The result card's request: one ready visual report bound to the linked report version. */
function visualReportScenario(state, tools, prompt, history) {
  if (!tools.has('investigation_write') && tools.has('tool_search'))
    return [toolCalls([['tool_search', { query: 'investigation_write' }]])];
  const link = prompt.match(RECORD_LINK);
  const reads = imageReads(
    history.filter((entry) => entry.role === 'tool').map((entry) => String(entry.content ?? '')),
  );
  const written = writtenRecords(state.toolResults);
  if (!written.visual_report && link && reads.length >= 2 && tools.has('investigation_write')) {
    const report = { artifactId: link[1], expectedHash: link[2] };
    return [
      toolCalls([
        writeCall(
          'visual_report',
          '这一帧改动前后的画面',
          {
            title: '这一帧改动前后的画面',
            mission: QA_MISSION,
            report,
            highlights: ['compare'],
            surface: {
              root: 'page',
              components: [
                { id: 'page', type: 'stack', children: ['compare', 'finding', 'views', 'next'] },
                {
                  id: 'compare',
                  type: 'imageCompare',
                  title: '改动前后',
                  before: reads[0].image,
                  after: reads[1].image,
                  caption: '左为改动前，右为改动后。',
                },
                {
                  id: 'finding',
                  type: 'callout',
                  tone: 'info',
                  title: '改动后画面整体变亮',
                  body: '左侧暗部的蓝色明显加深。',
                  claimId: 'claim-qa',
                },
                {
                  id: 'views',
                  type: 'tabs',
                  tabs: [
                    { label: '看到了什么', child: 'seen' },
                    { label: '画面从哪里来', child: 'source' },
                  ],
                },
                { id: 'seen', type: 'stack', children: ['claim', 'basis'] },
                { id: 'claim', type: 'claim', claimId: 'claim-qa' },
                {
                  id: 'basis',
                  type: 'text',
                  markdown: '两张画面都来自工具回执，结论只依据画面本身，没有回放或实测。',
                },
                { id: 'source', type: 'stack', children: ['scope', 'order'] },
                {
                  id: 'scope',
                  type: 'badges',
                  items: [
                    { label: '画面对比', tone: 'info' },
                    { label: '没有回放', tone: 'warning' },
                  ],
                },
                {
                  id: 'order',
                  type: 'diagram',
                  title: '这一帧的绘制顺序',
                  mermaid: 'flowchart LR\n  A[清屏] --> B[绘制场景] --> C[后处理] --> D[呈现]',
                },
                {
                  id: 'next',
                  type: 'actions',
                  items: [
                    { label: '追问暗部为什么变蓝', action: { type: 'ask', prompt: '左侧暗部的蓝色为什么加深？' } },
                    { label: '导出技术报告', action: { type: 'exportDeveloperReport' } },
                  ],
                },
              ],
            },
          },
          { status: 'ready', sourceRefs: [report] },
        ),
      ]),
    ];
  }
  if (!written.visual_report) return text([`视觉报告没有写成：${state.toolResults.at(-1) ?? '没有找到报告链接。'}`]);
  return text(['视觉报告已经写好，可以从结果卡打开。']);
}

const SURFACE_LINK = /\[[^\]]*\]\((session:\/\/surfaces\/[0-9a-f]{16}\.json#sha256:[0-9a-f]{64})\)/;

const TOOL_OUTPUT_REF = /^(?:Evidence )?ref: (session:\/\/tool-outputs\/\S+\.json)/m;

/** qa:ui: the turn's context, then one chat surface bound to it and qa:report's records, then an answer around its link. */
function chatSurfaceScenario(state, tools, history) {
  const link = state.toolResults.map((result) => result.match(SURFACE_LINK)).find(Boolean);
  if (link)
    return text([
      '改动后画面整体变亮，',
      '左侧暗部的蓝色明显加深。',
      `\n\n[界面](${link[1]})\n\n`,
      '两张画面都有工具回执，',
      '结论只依据画面本身。',
    ]);
  const reads = imageReads(
    history.filter((entry) => entry.role === 'tool').map((entry) => String(entry.content ?? '')),
  );
  const usage = state.toolResults.map((result) => result.match(TOOL_OUTPUT_REF)).find(Boolean);
  if (state.step === 0 && reads.length >= 2 && tools.has('present_ui') && tools.has('runtime_context'))
    return [...thinking(['先读本轮的上下文用量。']), toolCalls([['runtime_context', {}]])];
  if (state.step > (usage ? 1 : 0) || reads.length < 2 || !tools.has('present_ui'))
    return text([`界面没有组合成：${state.toolResults.at(-1) ?? '先在这个会话里运行 qa:report。'}`]);
  const context = usage
    ? [
        {
          id: 'context',
          type: 'stat',
          label: '本轮上下文',
          value: { from: 'toolOutput', toolOutput: usage[1], pointer: '/usage/occupiedTokens' },
          format: 'tokens',
        },
      ]
    : [];
  return [
    ...thinking(['把改动前后的对比和结论放进一个小界面。']),
    toolCalls([
      [
        'present_ui',
        {
          surface: {
            root: 'answer',
            components: [
              {
                id: 'answer',
                type: 'stack',
                children: ['compare', 'finding', ...context.map((component) => component.id), 'basis', 'next'],
              },
              { id: 'compare', type: 'imageCompare', title: '改动前后', before: reads[0].image, after: reads[1].image },
              {
                id: 'finding',
                type: 'callout',
                tone: 'info',
                title: '改动后画面整体变亮',
                body: '左侧暗部的蓝色明显加深。',
                claimId: 'claim-qa',
              },
              ...context,
              { id: 'basis', type: 'collapsible', title: '依据', children: ['chain', 'scope'] },
              {
                id: 'chain',
                type: 'evidenceChain',
                title: '论证',
                items: [{ evidenceId: 'ev-qa' }, { claimId: 'claim-qa' }],
              },
              {
                id: 'scope',
                type: 'badges',
                items: [
                  { label: '画面对比', tone: 'info' },
                  { label: '没有回放', tone: 'warning' },
                ],
              },
              {
                id: 'next',
                type: 'actions',
                items: [
                  { label: '追问暗部为什么变蓝', action: { type: 'ask', prompt: '左侧暗部的蓝色为什么加深？' } },
                  ...(usage ? [{ label: '查看逐轮用量', action: { type: 'openUsageReport' } }] : []),
                ],
              },
            ],
          },
        },
      ],
    ]),
  ];
}

const CLOSING_REVIEW_MARKER = 'You are the closing review of an approved investigation.';
const PREMATURE_ANSWER = ['## 结论\n\n工作区里没有 capture，调查到此为止。\n'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(payload));
}

const message = (fields) => ({
  model: MODEL,
  created_at: new Date().toISOString(),
  message: { role: 'assistant', content: '', ...fields },
  done: false,
});
const toolCalls = (calls) =>
  message({ tool_calls: calls.map(([name, args]) => ({ function: { name, arguments: args } })) });
const thinking = (lines) => lines.map((text) => message({ thinking: text }));
const text = (lines) => lines.map((content) => message({ content }));

/** What one image costs a vision model's prompt, the order llava-style encoders spend. */
const IMAGE_PROMPT_TOKENS = 768;

/**
 * The prompt size the stub reports, so the context panel calibrates against a number that grows with the request:
 * four characters a token over the messages and tool schemas, and a fixed cost for each image instead of its base64.
 */
function promptTokens(body) {
  const messages = body.messages ?? [];
  const images = messages.reduce((count, entry) => count + (entry.images?.length ?? 0), 0);
  const textual = messages.map(({ images: _images, ...rest }) => rest);
  return (
    Math.ceil(JSON.stringify({ messages: textual, tools: body.tools ?? [] }).length / 4) + images * IMAGE_PROMPT_TOKENS
  );
}

async function streamChat(response, chunks, prompt) {
  response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  for (const chunk of chunks) {
    response.write(`${JSON.stringify(chunk)}\n`);
    await sleep(CHUNK_DELAY_MS);
  }
  response.end(
    `${JSON.stringify({
      model: MODEL,
      created_at: new Date().toISOString(),
      message: { role: 'assistant', content: '' },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: prompt,
      eval_count: 80,
    })}\n`,
  );
}

/**
 * Runtime follow-ups continue the scripted turn rather than start a new one: Markdown-headed prompts, and the pixels a
 * tool returned, which the runtime delivers as their own user message after the tool result.
 */
/** The first record of `kind` an investigation_list result named, with its content URI and hash. */
function listedRecord(results, kind) {
  for (const result of results)
    for (const line of result.split('\n')) {
      if (!line.startsWith('{')) continue;
      const item = JSON.parse(line);
      if (item.kind === kind) return item;
    }
  return null;
}

/** One distilled check, resting on qa:report's claim at the version the child listed. */
function proposalWrite(claim) {
  return writeCall(
    'knowledge_proposal',
    '对照改动前后的两张读图',
    {
      items: [
        {
          action: 'add',
          type: 'pattern',
          title: '判断画面变化时先对照改动前后的两张读图',
          body: '怀疑某个改动让画面变亮或偏色时，先在同一视角读取改动前后的两张画面并逐区对照，确定变化的方向和区域，再决定要不要回放。',
          rationale: '这次调查只凭两张带回执的读图就确定了变化方向，没有用到回放。',
          scope: { pipelineStage: 'Present', exclusions: { capture: ['需要逐像素数值的对比'] } },
          verification: { level: 'observed', note: '两张画面都有工具回执，变化方向由读图直接看到。' },
          sourceRefs: [{ uri: claim.contentUri, expectedHash: claim.contentHash }],
          relatedCards: [],
          negative: {
            when: '只凭一张改动后的画面判断',
            whatFailed: '没有基线时无法判断变亮是改动造成的',
            why: '单张画面没有可比较的对象',
            evidence: '这次调查的结论只来自两张画面的对照',
            doNotRetryUnless: '有可信的基线数值',
          },
        },
      ],
    },
    { status: 'ready', sourceRefs: [{ artifactId: claim.artifactId, expectedHash: claim.contentHash }] },
  );
}

/** The Researcher child of qa:distill: list the claim, write one proposal citing it, then declare with its link. */
function distillChild(state, tools) {
  const proposal = writtenRecords(state.toolResults).knowledge_proposal;
  const link = proposal && `session://investigation/records/${proposal.artifactId}.json#${proposal.expectedHash}`;
  const declared = state.toolResults.some((result) => result.includes('Turn completion recorded'));
  if (declared && link) return text([`已写好提炼建议 ${link}`]);
  if (link && tools.has('turn_complete'))
    return [
      toolCalls([
        [
          'turn_complete',
          {
            disposition: 'completed',
            result: {
              summary: `已写好提炼建议 ${link}`,
              outputs: {},
              counterevidence: [],
              unresolved: [],
              scope: '只读这次调查的记录',
              sideEffects: [],
              recoveryState: [],
            },
          },
        ],
      ]),
    ];
  if (state.step === 0 && !tools.has('investigation_list') && tools.has('tool_search'))
    return [
      ...thinking(['先找到这次调查的结论记录，', '再判断哪些值得沉淀。']),
      toolCalls([['tool_search', { query: 'investigation_list investigation_write' }]]),
    ];
  const listed = state.toolResults.some((result) => /^artifacts\t|^No Investigation artifacts/.test(result));
  if (!listed && tools.has('investigation_list'))
    return [toolCalls([['investigation_list', { kind: 'claim', status: 'ready' }]])];
  const claim = listedRecord(state.toolResults, 'claim');
  const attempted = state.toolResults.length > (tools.has('tool_search') ? 2 : 1);
  if (claim && !attempted && tools.has('investigation_write')) return [toolCalls([proposalWrite(claim)])];
  return text([`没有写成提炼建议：${state.toolResults.at(-1) ?? '没有可用的工具。'}`]);
}

/** The surface qa:distill presents: what was distilled, and the 「创建知识候选」 ask carrying the proposal link. */
function proposalSurface(link) {
  return {
    root: 'answer',
    components: [
      { id: 'answer', type: 'stack', children: ['words', 'next'] },
      { id: 'words', type: 'text', markdown: '这条检查方法可以收进知识库，先打开提炼建议看看适用范围和来源。' },
      {
        id: 'next',
        type: 'actions',
        items: [
          {
            label: '创建知识候选',
            action: { type: 'ask', prompt: `按 $knowledge-candidate 用[知识提炼建议](${link})创建知识候选。` },
          },
        ],
      },
    ],
  };
}

/** qa:distill: delegate the distillation, then present its proposal with the ask, then answer around the surface. */
function distillScenario(state, tools) {
  const surface = state.toolResults.map((result) => result.match(SURFACE_LINK)).find(Boolean);
  const proposal = state.toolResults.map((result) => result.match(PROPOSAL_LINK)).find(Boolean);
  if (surface && proposal)
    return text([
      `这次调查里有一条值得沉淀的检查方法，Researcher 已写成[知识提炼建议](${proposal[1]})。`,
      `\n\n[界面](${surface[1]})\n\n`,
      '要收进知识库，点「创建知识候选」，候选会进入知识中心等待审核。',
    ]);
  const called = (name) =>
    state.after.some((entry) => (entry.tool_calls ?? []).some((call) => call.function?.name === name));
  if (proposal && !called('present_ui') && tools.has('present_ui'))
    return [toolCalls([['present_ui', { surface: proposalSurface(proposal[1]) }]])];
  if (proposal || called('subagent')) return text([`提炼没有完成：${state.toolResults.at(-1) ?? '没有可用的工具。'}`]);
  if (!tools.has('subagent') && tools.has('tool_search'))
    return [
      ...thinking(['调查已经收敛，', '让 Researcher 把可复用的部分整理成提炼建议。']),
      toolCalls([['tool_search', { query: 'subagent' }]]),
    ];
  if (tools.has('subagent')) return [toolCalls([['subagent', DISTILL_DELEGATION]])];
  return text(['委派工具不可用，没有提炼。']);
}

/** The 「创建知识候选」 ask: load the candidate tool, create the Candidate from the linked proposal, then answer. */
function candidateScenario(state, tools) {
  const link = state.prompt.match(RECORD_LINK);
  const created = state.toolResults.find((result) => /^created\t/m.test(result));
  if (created) return text(['已创建知识候选，它在知识中心等待审核。']);
  if (state.toolResults.length >= 2 || !link)
    return text([`没有创建知识候选：${state.toolResults.at(-1) ?? '没有找到提炼建议的链接。'}`]);
  if (!tools.has('knowledge_candidate_create') && tools.has('tool_search'))
    return [toolCalls([['tool_search', { query: 'knowledge_candidate_create' }]])];
  if (!tools.has('knowledge_candidate_create')) return text(['创建知识候选的工具不可用。']);
  return [
    toolCalls([
      [
        'knowledge_candidate_create',
        { proposal: { artifactId: link[1], expectedHash: link[2] }, explicitUserIntent: true },
      ],
    ]),
  ];
}

const isRuntimeFollowUp = (entry) =>
  typeof entry.content === 'string' &&
  (entry.content.startsWith('# ') || entry.content.startsWith('Images from tool '));

const lastPlanningPrompt = (messages) =>
  messages
    .map(
      (entry) =>
        entry.role === 'user' &&
        !isRuntimeFollowUp(entry) &&
        typeof entry.content === 'string' &&
        (entry.content.includes('qa:plan') || entry.content.includes('qa:partial')),
    )
    .lastIndexOf(true);

/** The latest user message and the tool results that followed it decide where the scripted turn is. */
function turnState(body) {
  const messages = body.messages ?? [];
  const lastUser = messages.map((entry) => entry.role === 'user' && !isRuntimeFollowUp(entry)).lastIndexOf(true);
  const after = messages.slice(lastUser + 1);
  const prompt = typeof messages[lastUser]?.content === 'string' ? messages[lastUser].content : '';
  return {
    scenario: prompt.includes(DELEGATION.task)
      ? 'qa:subagent-child'
      : prompt.includes(DISTILL_DELEGATION.task)
        ? 'qa:distill-child'
        : CANDIDATE_REQUEST.test(prompt)
          ? 'qa:candidate'
          : VISUAL_REPORT_REQUEST.test(prompt)
            ? 'qa:visual-report'
            : ([
                'qa:loops',
                'qa:ask',
                'qa:long',
                'qa:plan',
                'qa:partial',
                'qa:subagent',
                'qa:markdown',
                'qa:report',
                'qa:ui',
                'qa:distill',
              ].find((keyword) => prompt.includes(keyword)) ??
              sessionScenario(messages.slice(0, lastUser)) ??
              'default'),
    prompt,
    history: messages.slice(0, lastUser),
    step: after.filter((entry) => entry.role === 'assistant').length,
    toolResults: after.filter((entry) => entry.role === 'tool').map((entry) => String(entry.content ?? '')),
    after,
    // Revisions count within the current planning flow, so a later plan in the same session starts at revision 1.
    planRevisions: messages
      .slice(lastPlanningPrompt(messages) + 1)
      .filter(
        (entry) =>
          entry.role === 'assistant' &&
          (entry.tool_calls ?? []).some((call) => call.function?.name === 'plan_artifact'),
      ).length,
  };
}

/**
 * A plan revision and an approved execution arrive as their own user messages without a keyword; the planning
 * message earlier in the session decides which scripted flow they continue.
 */
function sessionScenario(history) {
  const prompts = history
    .filter((entry) => entry.role === 'user' && !isRuntimeFollowUp(entry))
    .map((entry) => String(entry.content ?? ''));
  const planning = prompts.findLast((prompt) => prompt.includes('qa:plan') || prompt.includes('qa:partial'));
  if (planning?.includes('qa:partial-skip')) return 'qa:partial-skip-flow';
  return planning?.includes('qa:partial') ? 'qa:partial-flow' : planning ? 'qa:plan-flow' : undefined;
}

function loopsScenario(state, tools) {
  if (state.step === 0 && tools.has('task_create')) {
    return [
      ...thinking(['这次要分三步做，', '先把任务列出来。']),
      toolCalls([
        [
          'task_create',
          { tasks: [{ subject: '列出工作区文件' }, { subject: '确认 capture 是否已导入' }, { subject: '整理结论' }] },
        ],
      ]),
    ];
  }
  if (state.step === 1) return [...text(['先看看工作区里有什么。']), toolCalls([['glob', { pattern: '*' }]])];
  // A Task settles only after it started, so the stub starts two first and settles them a loop later.
  const [first, second, third] = [...state.toolResults.join('\n').matchAll(/Created (?:#\d+ )?(\S+?):/g)].map(
    (match) => match[1],
  );
  if (state.step === 2 && tools.has('task_update') && first && third) {
    return [
      ...thinking(['文件已经列出，', '先开始第一项和第三项。']),
      toolCalls([
        ['task_update', { taskId: first, status: 'in_progress' }],
        ['task_update', { taskId: third, status: 'in_progress' }],
      ]),
    ];
  }
  // Every Task ends settled (done, cancelled, blocked), so the runtime does not ask for another loop.
  if (state.step === 3 && tools.has('task_update') && first && second && third) {
    return [
      ...thinking(['第一项完成了，', '第二项不需要了，第三项要等 capture。']),
      toolCalls([
        ['task_update', { taskId: first, status: 'completed' }],
        [
          'task_update',
          { taskId: second, status: 'cancelled', statusReason: '工作区里没有 capture，这一项不再需要。' },
        ],
        ['task_update', { taskId: third, status: 'blocked', statusReason: '等待 capture 导入后才能整理结论。' }],
      ]),
    ];
  }
  return [...thinking(['信息已经够了，', '可以给出结论。']), ...text(ANSWER)];
}

const LONG_STEPS = 50;
/** One step of six parallel reads that mixes the three primitive families a real investigation uses. */
function longStepCalls(step, tools) {
  return Array.from({ length: 6 }, (_, index) => {
    const slot = (step + index) % 3;
    if (slot === 1 && tools.has('grep')) return ['grep', { pattern: index % 2 ? 'draw' : 'pipeline', path: '.' }];
    if (slot === 2 && tools.has('read_file')) return ['read_file', { path: 'docs/notes.md' }];
    return ['glob', { pattern: index % 2 ? '**/*.rdc' : 'docs/*' }];
  });
}

function longScenario(state, tools) {
  if (state.step < LONG_STEPS && tools.has('glob')) {
    const lead =
      state.step === 0
        ? thinking(['需要多轮核对列举结果，', '每轮并行执行。'])
        : state.step % 10 === 0
          ? text([`第 ${state.step / 10} 组核对完成，结果与上一组一致，继续下一组。`])
          : state.step % 7 === 0
            ? thinking(['这一轮的结果和上一轮相同，', '继续扩大范围。'])
            : [];
    return [...lead, toolCalls(longStepCalls(state.step, tools))];
  }
  return text(LONG_ANSWER);
}

const resultText = (entry) => (entry.role === 'tool' ? String(entry.content ?? '') : '');
const isDeclarationResult = (entry) => /^Turn completion (accepted|not accepted|recorded)/.test(resultText(entry));
const isAcceptance = (entry) => /^Turn completion (accepted|recorded)/.test(resultText(entry));

/**
 * The approved execution of qa:partial: two checks, a partial declaration, then whatever the closing review decided.
 * After a rejection the stub runs the one check it named and declares again; after an acceptance it replies. With
 * `premature`, it first writes a reply without declaring, which the runtime sends back. It never invents progress.
 */
function partialExecution(state, tools, premature) {
  const { after } = state;
  if (state.toolResults.length === 0)
    return [
      ...thinking(['先核对工作区里有没有 capture，', '再决定能做到哪一步。']),
      toolCalls([['glob', { pattern: '*' }]]),
    ];
  if (state.toolResults.length === 1)
    return [
      ...text(['工作区根目录没有 capture，再看看 docs 目录。']),
      toolCalls([
        ['glob', { pattern: 'docs/*' }],
        ['glob', { pattern: '**/*.rdc' }],
      ]),
    ];
  const lastDeclaration = after.findLastIndex(isDeclarationResult);
  if (lastDeclaration < 0) return [toolCalls([['turn_complete', PARTIAL_COMPLETION]])];
  if (isAcceptance(after[lastDeclaration])) return text(PARTIAL_ANSWER);
  const since = after.slice(lastDeclaration + 1);
  const replied = since.some((entry) => entry.role === 'assistant' && !(entry.tool_calls ?? []).length);
  if (premature && !replied) return text(PREMATURE_ANSWER);
  if (!since.some((entry) => entry.role === 'tool'))
    return [
      ...thinking(['收尾复核要求在整个工作区再找一次，', '换个范围找 capture。']),
      toolCalls([['glob', { pattern: '**/*.rdc' }]]),
    ];
  return [toolCalls([['turn_complete', PARTIAL_COMPLETION]])];
}

/** A closing review's strict verdict: the turn's first partial is sent back once, everything else is accepted. */
function closingReviewVerdict(body) {
  const materials = JSON.parse(
    String((body.messages ?? []).findLast((entry) => entry.role === 'user')?.content ?? '{}'),
  );
  const rejectedBefore = (materials.previousVerdicts ?? []).some((verdict) => verdict.verdict === 'reject');
  const verdict =
    materials.declaration?.disposition === 'partial' && !rejectedBefore
      ? {
          verdict: 'reject',
          basis: '只核对了根目录和 docs 目录，整个工作区还没有找过 capture。',
          action: {
            kind: 'investigate',
            instruction: '在整个工作区里再查一次 .rdc 文件，然后重新声明。',
            decides: '找到 .rdc 文件时，受阻的结论就不成立。',
            refs: [],
          },
        }
      : { verdict: 'accept', basis: '批准范围内能做的检查都已做完，剩余工作要等 capture 导入。', action: null };
  return text([JSON.stringify(verdict)]);
}

function chatChunks(body) {
  const system = String((body.messages ?? []).find((entry) => entry.role === 'system')?.content ?? '');
  if (!(body.tools ?? []).length && system.startsWith(CLOSING_REVIEW_MARKER)) return closingReviewVerdict(body);
  const tools = new Set((body.tools ?? []).map((tool) => tool.function?.name));
  if (tools.has('capability_check')) return [toolCalls([['capability_check', { ok: true }]])];
  const state = turnState(body);
  if (state.scenario === 'qa:loops') return loopsScenario(state, tools);
  if (state.scenario === 'qa:ask') {
    if (state.toolResults.some((result) => result.startsWith('Q1: Which capture'))) {
      return text(['Both answers were received.']);
    }
    if (!tools.has('ask_user') && tools.has('tool_search') && state.step === 0) {
      return [toolCalls([['tool_search', { query: 'ask_user' }]])];
    }
    if (!tools.has('ask_user')) return text(['The question tool is unavailable.']);
    return [
      toolCalls([
        [
          'ask_user',
          {
            questions: [
              {
                questionId: 'capture',
                prompt: 'Which capture should I inspect?',
                allowFreeform: false,
                options: [
                  { optionId: 'android', label: 'Android capture' },
                  { optionId: 'local', label: 'Local capture' },
                ],
              },
              { questionId: 'event', prompt: 'Which event should I use as the starting point?', allowFreeform: true },
            ],
          },
        ],
      ]),
    ];
  }
  if (state.scenario === 'qa:long') return longScenario(state, tools);
  if (state.scenario === 'qa:markdown') return text(MARKDOWN_ANSWER);
  if (state.scenario === 'qa:report') return reportScenario(state, tools);
  if (state.scenario === 'qa:ui') return chatSurfaceScenario(state, tools, state.history);
  if (state.scenario === 'qa:visual-report') return visualReportScenario(state, tools, state.prompt, state.history);
  if (state.scenario === 'qa:distill') return distillScenario(state, tools);
  if (state.scenario === 'qa:distill-child') return distillChild(state, tools);
  if (state.scenario === 'qa:candidate') return candidateScenario(state, tools);
  if (state.scenario === 'qa:subagent') {
    // subagent is a deferred tool: load it through tool_search first, then delegate once and answer.
    const delegated = state.toolResults.length >= 2;
    if (!delegated && !tools.has('subagent') && tools.has('tool_search')) {
      return [
        ...thinking(['这件事交给 Verifier 去核对，', '我等它的结论。']),
        toolCalls([['tool_search', { query: 'subagent' }]]),
      ];
    }
    if (!delegated && tools.has('subagent')) return [toolCalls([['subagent', DELEGATION]])];
    return text(['Verifier 核对完了：工作区里没有 capture，需要先导入再继续。']);
  }
  if (state.scenario === 'qa:subagent-child') {
    const declared = state.toolResults.some((result) => result.includes('Turn completion recorded'));
    if (!declared && tools.has('turn_complete'))
      return [
        ...thinking(['工作区里没有 .rdc 文件，', '结论可以交回。']),
        toolCalls([['turn_complete', CHILD_COMPLETION]]),
      ];
    return text(['工作区里没有 .rdc capture，需要先导入。']);
  }
  const planning = ['qa:plan', 'qa:partial', 'qa:plan-flow', 'qa:partial-flow', 'qa:partial-skip-flow'].includes(
    state.scenario,
  );
  // A rejected revision comes back as the plan_artifact result in the same turn; the stub submits the next one.
  const rejected = state.toolResults.at(-1)?.startsWith('rejected\nfeedback:');
  if (planning && tools.has('plan_artifact') && (state.step === 0 || rejected)) {
    const revision = state.planRevisions + 1;
    return [
      ...thinking(
        revision === 1 ? ['先把调查计划写出来，', '交给用户审阅。'] : ['按反馈修改计划，', '补上复核和未知项的步骤。'],
      ),
      toolCalls([['plan_artifact', planRevision(revision)]]),
    ];
  }
  if (state.scenario.startsWith('qa:partial') && state.scenario.endsWith('-flow') && tools.has('turn_complete'))
    return partialExecution(state, tools, state.scenario === 'qa:partial-skip-flow');
  const declared = state.toolResults.some((result) => /^Turn completion (accepted|recorded)/.test(result));
  if (tools.has('turn_complete') && state.toolResults.length > 0 && !declared)
    return [toolCalls([['turn_complete', BLOCKED_COMPLETION]])];
  if (state.toolResults.length > 0 || !tools.has('glob')) return text(ANSWER);
  return [...thinking(THINKING), toolCalls([['glob', { pattern: '*' }]])];
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    console.log(`[qa-ollama-stub] ${request.method} ${url.pathname}`);
    if (request.method === 'GET' && url.pathname === '/api/tags') {
      return json(response, 200, {
        models: MODELS.map(({ name }) => ({ name, model: name, details: { family: name.split(':')[0] } })),
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/show') {
      const body = await readBody(request);
      const model = MODELS.find(({ name }) => name === body.model);
      if (!model) return json(response, 404, { error: `model "${body.model}" not found` });
      const family = model.name.split(':')[0];
      return json(response, 200, {
        capabilities: model.capabilities,
        model_info: { 'general.architecture': family, [`${family}.context_length`]: model.contextLength },
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/chat') {
      const body = await readBody(request);
      const state = turnState(body);
      console.log(
        `[qa-ollama-stub]   scenario=${state.scenario} step=${state.step} think=${body.think ?? '(unset)'} tools=${(body.tools ?? []).length}`,
      );
      // The delegated child answers after a pause so the running subagent card stays on screen long enough to inspect.
      if (state.scenario === 'qa:subagent-child' && state.step === 0) await sleep(CHILD_DELAY_MS);
      return await streamChat(response, chatChunks(body), promptTokens(body));
    }
    return json(response, 404, { error: 'not found' });
  } catch (error) {
    return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(port, '127.0.0.1', () => console.log(`[qa-ollama-stub] listening on http://127.0.0.1:${port}`));
