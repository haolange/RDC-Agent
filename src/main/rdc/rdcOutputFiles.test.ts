import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { validateExecutionEvidence } from './RdcValidatedEvidence';
import { RdcOutputFiles, rdcExistingOutputFiles } from './rdcOutputFiles';
import type { RdcOperationDefinition } from './RdcOperationCatalog';

const definition = {
  name: 'rd.export.texture',
  path_inputs: [{ name: 'output_path', access: 'write' }],
} as RdcOperationDefinition;
const envelope = (data: Record<string, unknown>) => ({ ok: true as const, result_kind: definition.name, data });
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-export-test-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});
function open(target: string, approved: string[] = [], operation = definition.name) {
  return new RdcOutputFiles(
    { ...definition, name: operation },
    { output_path: target },
    {
      projectRootPath: root,
      projectId: 'project',
      sessionId: 'session',
      workspaceRoot: root,
      rdcOverwriteFiles: approved.flatMap((output_path) => rdcExistingOutputFiles(definition, { output_path })),
    },
  );
}

it('publishes derived multi-format names and relocates nested native result and artifact paths', () => {
  const target = path.join(root, 'a.jpeg');
  const outputs = open(target);
  const nativePath = String(outputs.args.output_path);
  expect(path.basename(nativePath)).toBe('a.jpeg');
  const png = path.join(path.dirname(nativePath), 'a_png.png');
  const jpg = path.join(path.dirname(nativePath), 'a_jpg.jpg');
  fs.writeFileSync(png, 'png');
  fs.writeFileSync(jpg, 'jpg');
  expect(fs.existsSync(path.join(root, 'a_png.png'))).toBe(false);
  const payload = outputs.publish({
    ...envelope({ exports: [{ saved_path: png }, { saved_path: jpg }] }),
    artifacts: [jpg],
  });
  const finalPng = path.join(root, 'a_png.png');
  const finalJpg = path.join(root, 'a_jpg.jpg');
  expect(payload.data.exports).toEqual([{ saved_path: finalPng }, { saved_path: finalJpg }]);
  expect(payload.artifacts).toEqual([finalJpg]);
  expect(outputs.evidenceImage({ output_path: target }, { image_path: finalPng })?.path).toBe(finalPng);
  outputs.commit();
  outputs.close();
  expect(fs.readdirSync(root).sort()).toEqual(['a_jpg.jpg', 'a_png.png']);
});

it('preserves a directory producer that wins a name while the native export is running and rolls back earlier files', () => {
  const target = path.join(root, 'bundle.with.extension');
  fs.mkdirSync(target);
  const outputs = open(target, [target]);
  const nativeDir = String(outputs.args.output_path);
  expect(fs.statSync(nativeDir).isDirectory()).toBe(true);
  fs.writeFileSync(path.join(nativeDir, 'a.bin'), 'native');
  fs.writeFileSync(path.join(nativeDir, 'b.bin'), 'native');
  fs.writeFileSync(path.join(target, 'b.bin'), 'concurrent');
  expect(rdcExistingOutputFiles(definition, { output_path: target })).toEqual([]);
  expect(() => outputs.publish(envelope({}))).toThrow(/already exists/);
  outputs.close();
  expect(fs.readdirSync(target)).toEqual(['b.bin']);
  expect(fs.readFileSync(path.join(target, 'b.bin'), 'utf8')).toBe('concurrent');
});

it('replaces only a specifically authorized regular file and restores it when delivery fails', () => {
  const target = path.join(root, 'texture.png');
  fs.writeFileSync(target, 'original');
  expect(rdcExistingOutputFiles(definition, { output_path: target })).toMatchObject([{ path: target }]);
  expect(() => open(target)).toThrow(/already exists/);
  const outputs = open(target, [target]);
  fs.writeFileSync(String(outputs.args.output_path), 'replacement');
  outputs.publish(envelope({}));
  expect(fs.readFileSync(target, 'utf8')).toBe('replacement');
  outputs.close();
  expect(fs.readFileSync(target, 'utf8')).toBe('original');
  expect(() => open(target, [target], 'rd.session.observe')).toThrow(/fresh PNG/);
});

it('keeps a late explicit-path collision and cleans a native failure without publishing incomplete files', () => {
  const target = path.join(root, 'texture.png');
  const first = open(target);
  const second = open(target);
  fs.writeFileSync(String(first.args.output_path), 'first');
  fs.writeFileSync(String(second.args.output_path), 'second');
  second.publish(envelope({}));
  second.commit();
  second.close();
  expect(() => first.publish(envelope({}))).toThrow(/already exists/);
  first.close();
  const failed = open(path.join(root, 'other.png'));
  fs.writeFileSync(String(failed.args.output_path), 'incomplete');
  failed.close();
  expect(fs.readdirSync(root)).toEqual(['texture.png']);
  expect(fs.readFileSync(target, 'utf8')).toBe('second');
});

it('retains native shader artifact paths and refuses a second producer before it can replace a shader', () => {
  const target = path.join(root, 'artifacts');
  const edit = 'rd.shader.edit_and_replace';
  const first = open(target, [], edit);
  expect(first.args.output_path).toBe(target);
  expect(() => open(target, [], edit)).toThrow(/new directory/);
  first.close();
  expect(fs.existsSync(target)).toBe(false);
  const second = open(target, [], edit);
  fs.writeFileSync(path.join(target, 'shader.txt'), 'native');
  second.commit();
  second.close();
  expect(fs.readFileSync(path.join(target, 'shader.txt'), 'utf8')).toBe('native');
});

it('relocates file references in exported manifests and preserves the original sibling data', () => {
  const target = path.join(root, 'bundle');
  const outputs = open(target, [], 'rd.export.shader_bundle');
  const nativeDir = String(outputs.args.output_path);
  fs.mkdirSync(nativeDir);
  const binary = path.join(nativeDir, 'ps-shader.bin');
  fs.writeFileSync(binary, Buffer.from([0, 12, 255]));
  fs.writeFileSync(path.join(nativeDir, 'shader_bundle.json'), JSON.stringify({ shaders: [{ binary }] }));
  const result = outputs.publish(envelope({ bundle_path: path.join(nativeDir, 'shader_bundle.json') }));
  outputs.commit();
  outputs.close();
  const manifest = JSON.parse(fs.readFileSync(String(result.data.bundle_path), 'utf8'));
  expect(manifest.shaders[0].binary).toBe(path.join(target, 'ps-shader.bin'));
  expect(fs.readFileSync(manifest.shaders[0].binary)).toEqual(Buffer.from([0, 12, 255]));
});

it('refuses a derived protected path and leaves a prior capture unchanged', () => {
  const capture = path.join(root, 'original.rdc');
  fs.writeFileSync(capture, 'capture');
  const outputs = open(path.join(root, 'export.png'), [capture]);
  fs.writeFileSync(path.join(path.dirname(String(outputs.args.output_path)), 'original.rdc'), 'native');
  expect(() => outputs.publish(envelope({}))).toThrow(/DENIED/);
  outputs.close();
  expect(fs.readdirSync(root)).toEqual(['original.rdc']);
  expect(fs.readFileSync(capture, 'utf8')).toBe('capture');
});

it('keeps the trailing directory hint of a new dotted directory after authorization canonicalizes its path', () => {
  const target = path.join(root, 'textures.export');
  const outputs = new RdcOutputFiles(
    definition,
    { output_path: target },
    {
      projectRootPath: root,
      workspaceRoot: root,
      projectId: 'project',
      sessionId: 'session',
    },
    { output_path: target + path.sep },
  );
  const staged = String(outputs.args.output_path);
  expect(staged.endsWith(path.sep)).toBe(true);
  fs.mkdirSync(staged);
  fs.writeFileSync(path.join(staged, 'selected.png'), 'png');
  outputs.publish(envelope({}));
  outputs.commit();
  outputs.close();
  expect(fs.readFileSync(path.join(target, 'selected.png'), 'utf8')).toBe('png');
});

it.each(['before native execution', 'during native execution'])('preserves a same-name replacement %s', (when) => {
  const target = path.join(root, 'measurement.png');
  fs.writeFileSync(target, 'approved');
  const args = { output_path: target };
  const context = {
    projectRootPath: root,
    workspaceRoot: root,
    projectId: 'p',
    sessionId: 's',
    rdcOverwriteFiles: rdcExistingOutputFiles(definition, args),
  };
  const swap = () => {
    fs.renameSync(target, path.join(root, 'original.png'));
    fs.writeFileSync(target, 'new data');
  };
  if (when === 'before native execution') {
    swap();
    expect(() => new RdcOutputFiles(definition, args, context)).toThrow(/changed before execution/);
  } else {
    const outputs = new RdcOutputFiles(definition, args, context);
    fs.writeFileSync(String(outputs.args.output_path), 'exported');
    swap();
    expect(() => outputs.publish(envelope({}))).toThrow(/changed before publication/);
    outputs.close();
  }
  expect(fs.readFileSync(target, 'utf8')).toBe('new data');
  expect(fs.readFileSync(path.join(root, 'original.png'), 'utf8')).toBe('approved');
});

it('rejects an image receipt when another valid PNG replaces the just-published image', async () => {
  const target = path.join(root, 'image.png');
  const args = { output_path: target };
  const outputs = open(target);
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]);
  fs.writeFileSync(String(outputs.args.output_path), png);
  const result = outputs.publish(
    envelope({ image_path: String(outputs.args.output_path), resolved_event_id: 11 }),
  ).data;
  const publishedImage = outputs.evidenceImage(args, result);
  fs.renameSync(target, path.join(root, 'published.png'));
  fs.writeFileSync(target, Buffer.concat([png, Buffer.from('other')]));
  await expect(
    validateExecutionEvidence(
      { ...definition, evidence_kind: 'measurement' },
      args,
      result,
      {
        workspaceRoot: root,
        projectRootPath: root,
        sessionId: 's',
        projectId: 'p',
        publishedImage,
      },
      'ctx',
      'exp',
    ),
  ).rejects.toThrow(/EVIDENCE_INVALID/);
  outputs.close();
  expect(fs.readFileSync(target)).toEqual(Buffer.concat([png, Buffer.from('other')]));
});

it('preserves both files if a new producer takes the approved name during exclusive publication', () => {
  const target = path.join(root, 'approved.png');
  fs.writeFileSync(target, 'original');
  const outputs = open(target, [target]);
  fs.writeFileSync(String(outputs.args.output_path), 'export');
  const link = fs.linkSync;
  const interference = vi.spyOn(fs, 'linkSync').mockImplementationOnce((from, to) => {
    fs.writeFileSync(to, 'later', { flag: 'wx' });
    link(from, to);
  });
  try {
    expect(() => outputs.publish(envelope({}))).toThrow(/Displaced file retained/);
  } finally {
    interference.mockRestore();
    outputs.close();
  }
  expect(fs.readFileSync(target, 'utf8')).toBe('later');
  const preserved = fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .find((file) => path.basename(file) === 'file');
  expect(fs.readFileSync(path.join(root, preserved!), 'utf8')).toBe('original');
});

it('rolls back other outputs when one overwritten file cannot be restored at its original name', () => {
  const first = path.join(root, 'a.png');
  const approved = path.join(root, 'b.png');
  fs.writeFileSync(approved, 'original');
  const args = { output_path: [first, approved] };
  const outputs = new RdcOutputFiles(definition, args, {
    projectRootPath: root,
    workspaceRoot: root,
    projectId: 'p',
    sessionId: 's',
    rdcOverwriteFiles: rdcExistingOutputFiles(definition, args),
  });
  for (const native of outputs.args.output_path as string[]) fs.writeFileSync(native, 'native');
  outputs.publish(envelope({}));
  fs.renameSync(approved, path.join(root, 'used.png'));
  fs.writeFileSync(approved, 'later');
  expect(() => outputs.close()).toThrow(/Displaced file retained/);
  expect(fs.existsSync(first)).toBe(false);
  expect(fs.readFileSync(approved, 'utf8')).toBe('later');
});
