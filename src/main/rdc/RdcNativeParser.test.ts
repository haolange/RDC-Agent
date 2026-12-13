import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_RDC_CLI_INVOKER } from '@shared/constants/appSettingsDefaults';
import { ShellInvocationService } from '../tools/ShellInvocationService';
import { rdcInstallationFiles } from '../platform/rdcLayout';
import { RdcCliInvokerService } from './RdcCliInvokerService';

const root = process.env.RDC_NATIVE_TOOLS_ROOT;
const files = root ? rdcInstallationFiles(root) : null;
describe.skipIf(!files)('external native parser contract (explicit installation)', () => {
  it('parses production invoker argv for every rdc_probe command shape; rejects fictional verbs', async () => {
    const calls: string[][] = [];
    class ParserCapture extends ShellInvocationService {
      override async invoke(request: Parameters<ShellInvocationService['invoke']>[0]) {
        calls.push((request.args ?? []).slice(1));
        return { exitCode: 0, stdout: '{}', stderr: '', duration_ms: 0 };
      }
    }
    const invoker = new RdcCliInvokerService(new ParserCapture());
    vi.spyOn(invoker, 'loadCatalog').mockResolvedValue({} as never);
    // The argv shapes rdc_probe and shell.rdc send: installation queries, the preview status and a catalog call.
    const commands: Array<[string, string[]]> = [
      ['version', ['--json']],
      ['doctor', []],
      ['tools', ['list']],
      ['session', ['preview', 'status', '--daemon-context', 'qa-parser-context']],
      [
        'call',
        [
          'rd.event.search_actions',
          '--args-json',
          JSON.stringify({ session_id: 'qa-parser-session', query: { name_contains: 'draw' } }),
          '--daemon-context',
          'qa-parser-context',
        ],
      ],
    ];
    for (const [command, args] of commands) {
      await invoker.executeCLI(command, args, {
        settings: { ...DEFAULT_RDC_CLI_INVOKER, enabled: true, command: files!.python, argsPrefix: [files!.entry] },
      });
    }
    const code = [
      'import sys,json,contextlib,io',
      'sys.path.insert(0,sys.argv[1])',
      'from rdc_tool.cli import _build_parser',
      'parser=_build_parser()',
      'for argv in json.loads(sys.argv[2]):',
      ' parsed=parser.parse_args(argv)',
      ' assert parsed.json is True, argv',
      'for argv in [["lease-open"],["lease-close"],["preview-status"],["probe"],["doctor","--session-id","app-id"]]:',
      ' try:',
      '  with contextlib.redirect_stderr(io.StringIO()): parser.parse_args(argv)',
      ' except SystemExit as e:',
      '  assert e.code != 0',
      ' else: raise AssertionError("invalid command accepted: " + str(argv))',
      'print("native parser cases passed")',
    ].join('\n');
    const result = spawnSync(files!.python, ['-c', code, path.resolve(root!), JSON.stringify(calls)], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(result.stderr).toBe('');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(calls).toHaveLength(commands.length);
  });
});
