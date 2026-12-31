/**
 * Primitive 工具集合统一导出。
 */
export { shellTool } from './ShellTool';
export { readFileTool } from './ReadFileTool';
export { artifactReadTool } from './ArtifactReadTool';
export { readImageTool } from './ReadImageTool';
export { codeInterpreterTool } from './CodeInterpreterTool';
export { toolScriptTool } from './ToolScriptTool';
export { writeFileTool } from './WriteFileTool';
export { editFileTool } from './EditFileTool';
export { globTool } from './GlobTool';
export { grepTool } from './GrepTool';
export { projectMapTool } from './ProjectMapTool';
export { gitAddTool, gitCommitTool, gitDiffTool, gitLogTool, gitStatusTool, gitUnstageTool } from './GitTool';
export { webFetchTool, webSearchTool } from './WebTools';
export { assertTextReadable, truncateOutput } from '../../../runtime/toolFiles';
export { matchShellHardDeny } from './shellHardDeny';
export * from '../../../runtime/toolLimits';

import { deleteFileTool, moveFileTool, copyFileTool } from '../file';
import { notebookEditTool } from '../system';
import { shellTool } from './ShellTool';
import { readFileTool } from './ReadFileTool';
import { artifactReadTool } from './ArtifactReadTool';
import { readImageTool } from './ReadImageTool';
import { codeInterpreterTool } from './CodeInterpreterTool';
import { toolScriptTool } from './ToolScriptTool';
import { writeFileTool } from './WriteFileTool';
import { editFileTool } from './EditFileTool';
import { globTool } from './GlobTool';
import { grepTool } from './GrepTool';
import { projectMapTool } from './ProjectMapTool';
import { gitAddTool, gitCommitTool, gitDiffTool, gitLogTool, gitStatusTool, gitUnstageTool } from './GitTool';
import { webFetchTool, webSearchTool } from './WebTools';
import type { AgentTool } from '../../agent/AgentTool';

/** 获取所有内置 primitive 工具。 */
export function getPrimitiveTools(): AgentTool[] {
  return [
    shellTool as unknown as AgentTool,
    readFileTool as unknown as AgentTool,
    artifactReadTool as unknown as AgentTool,
    readImageTool as unknown as AgentTool,
    writeFileTool as unknown as AgentTool,
    editFileTool as unknown as AgentTool,
    globTool as unknown as AgentTool,
    grepTool as unknown as AgentTool,
    projectMapTool,
    gitStatusTool as unknown as AgentTool,
    gitDiffTool as unknown as AgentTool,
    gitLogTool as unknown as AgentTool,
    gitAddTool as unknown as AgentTool,
    gitUnstageTool as unknown as AgentTool,
    gitCommitTool as unknown as AgentTool,
    webFetchTool as unknown as AgentTool,
    webSearchTool as unknown as AgentTool,
    deleteFileTool as unknown as AgentTool,
    moveFileTool as unknown as AgentTool,
    copyFileTool as unknown as AgentTool,
    notebookEditTool as unknown as AgentTool,
    codeInterpreterTool as unknown as AgentTool,
    toolScriptTool as unknown as AgentTool,
  ];
}
