import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StorageIo } from '../../runtime/StorageIo';
import { SessionArtifactResolver } from '../artifacts/SessionArtifactResolver';
import { parsePlanTaskRequirements, renderPlanTaskRequirements } from './planTaskRequirements';
import { LIVE_PLAN_URI, PlanArtifactWriter, composePlanMarkdown, sectionsFromMarkdown } from './sessionPlanArtifact';
import type { PlanTaskRequirement } from './planTaskRequirements';

describe('PlanArtifactWriter', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function fixture() {
    const projectsRoot = await mkdtemp(path.join(os.tmpdir(), 'rdc-plan-artifact-'));
    roots.push(projectsRoot);
    const sessionPath = path.join(projectsRoot, 'sess');
    await mkdir(sessionPath, { recursive: true });
    await writeFile(
      path.join(sessionPath, 'session.json'),
      JSON.stringify({
        sessionId: 'sess',
        projectId: 'p',
        title: 't',
        goal: '',
        sessionPath,
        createdAt: 1,
        updatedAt: 1,
      }),
      'utf8',
    );

    const resolver = new SessionArtifactResolver({ resolveSessionPath: () => sessionPath, io: new StorageIo() });
    const writer = new PlanArtifactWriter(resolver);
    return { writer, resolver };
  }

  it('overwrites session://plans/plan.md and freezes an approved copy', async () => {
    const { writer } = await fixture();
    const first = writer.writeLivePlan('sess', '# first\n\n## Goal\none\n');
    const second = writer.writeLivePlan('sess', '# second\n\n## Goal\ntwo\n');
    expect(first.uri).toBe(LIVE_PLAN_URI);
    expect(second.uri).toBe(LIVE_PLAN_URI);
    expect(first.hash).not.toBe(second.hash);
    const frozen = writer.stageFrozenPlan('sess', second.hash);
    expect(frozen.uri).toMatch(/^session:\/\/plans\/plan-\d{4}-\d{2}-\d{2}T\d+Z-[a-f0-9]{8}\.md$/);
    expect(frozen.hash).toBe(second.hash);
    writer.writeFrozenPlan('sess', frozen);
    expect(writer.readMarkdown('sess', frozen.uri, second.hash).markdown).toContain('## Goal\ntwo');
    writer.discardFrozenPlan('sess', frozen.uri);
    expect(() => writer.readMarkdown('sess', frozen.uri, second.hash)).toThrow('PLAN_NOT_FOUND');
    const live = writer.readMarkdown('sess', LIVE_PLAN_URI, second.hash);
    expect(live.markdown).toContain('## Goal\ntwo');
  });
  it('rejects a retired contract when opening a live or frozen plan and leaves the original file intact', async () => {
    const { writer, resolver } = await fixture();
    const markdown =
      '## Investigation execution contract\n\n```json\n{"mission":"debugger","authorizations":[]}\n```\n';
    for (const uri of [LIVE_PLAN_URI, 'session://plans/plan-historical.md']) {
      const { hash } = resolver.write('sess', uri, markdown);
      const { absolutePath } = resolver.resolve('sess', uri);
      expect(() => writer.readMarkdown('sess', uri, hash)).toThrowError(
        expect.objectContaining({ code: 'STORAGE_SCHEMA', message: expect.stringContaining(absolutePath) }),
      );
      expect(await readFile(absolutePath, 'utf8')).toBe(markdown);
    }
  });
});

describe('plan markdown helpers', () => {
  const task: PlanTaskRequirement = {
    taskId: 'task-review',
    revision: 3,
    subject: 'Independent review',
    description: 'Review current material only.',
    blockedBy: ['task-generation'],
    completionRequirements: [{ key: 'review', kind: 'text' }],
    executionRequirements: {
      mode: 'subagent',
      requiredSkillIds: ['review-method'],
      independentOfTaskIds: ['task-generation'],
    },
  };

  it('includes the exact main-owned Task obligations in the reviewed and hashed Markdown', () => {
    const input = { title: 'Plan', summary: ['Goal'], content: '## Work\nRead and verify.' };
    const markdown = composePlanMarkdown({ ...input, taskRequirements: [task] });
    expect(parsePlanTaskRequirements(markdown)).toEqual([task]);
    expect(sectionsFromMarkdown(markdown).map((section) => section.heading)).toEqual(['Work']);
    expect(
      composePlanMarkdown({
        ...input,
        taskRequirements: [
          {
            ...task,
            completionRequirements: [
              { key: 'review', kind: 'text' },
              { key: 'limitations', kind: 'text' },
            ],
          },
        ],
      }),
    ).not.toBe(markdown);
    expect(() => composePlanMarkdown({ ...input, content: markdown })).toThrow('generated from requiredTaskIds');
  });

  it('keeps old plans readable without inferring execution proofs from prose', () => {
    expect(parsePlanTaskRequirements('# Plan\n\nMust delegate the review.')).toEqual([]);
    expect(() => parsePlanTaskRequirements('## Task execution requirements\ninvalid')).toThrow('malformed');
    const section = renderPlanTaskRequirements([task]);
    expect(() => parsePlanTaskRequirements(section + section)).toThrow('duplicate');
    expect(() => parsePlanTaskRequirements(section + '\nUnbound trailing instructions.')).toThrow('terminate');
    expect(() =>
      renderPlanTaskRequirements([
        { ...task, executionRequirements: { ...task.executionRequirements!, mode: 'direct' } },
      ]),
    ).toThrow();
  });

  it('composes title, summary and content then splits ## sections', () => {
    const markdown = composePlanMarkdown({
      title: 'Frame drop',
      summary: ['Check GPU', 'Compare EID'],
      content: '## Goal\nFind the drop.\n## Inputs\nCapture A.',
    });
    expect(markdown).toContain('# Frame drop');
    expect(markdown).toContain('- Check GPU');
    expect(sectionsFromMarkdown(markdown)).toEqual([
      { heading: 'Goal', body: 'Find the drop.' },
      { heading: 'Inputs', body: 'Capture A.' },
    ]);
  });
});
