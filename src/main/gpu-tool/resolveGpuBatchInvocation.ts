import { AppError } from '@shared/errors/appError';
export function resolveGpuBatchInvocation(command: string, args: string[]): { command: string; args: string[] } {
  if (/\.bat$/i.test(command.trim()) || [command, ...args].some((value) => /gpu_bat_launcher\.ps1/i.test(value))) {
    throw new AppError('GPU_BAT_REJECTED', 'configure the bundled Python and cli/run_cli.py.');
  }
  return { command, args };
}
