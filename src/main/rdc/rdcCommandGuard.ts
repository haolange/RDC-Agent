import type { ShellCommandGuard } from '../agent-runtime/permissions/shellFileToolBypass';

/** Direct CLI calls bypass the frozen installation and the owning replay lease. */
export const rdcCommandGuard: ShellCommandGuard = (name, args) => {
  if (
    name === 'rdc-tool' ||
    name === 'renderdoccmd' ||
    name === 'qrenderdoc' ||
    ((name === 'py' || /^python(?:\d+(?:\.\d+)*)?$/.test(name)) &&
      (args.some((arg) => /(?:^|[/\\])run_cli\.py$/i.test(arg)) ||
        args.some((arg, index) => arg === '-m' && args[index + 1] === 'rdc_tool.cli'))) ||
    (['pwsh', 'powershell'].includes(name) && args.some((arg) => /(?:^|[/\\])rdc_bat_launcher\.ps1$/i.test(arg)))
  ) {
    return {
      code: 'RDC_VIA_COMMAND_DENIED',
      reason: 'use the rdc tool with the frozen installation and owning lease.',
    };
  }
  return null;
};
