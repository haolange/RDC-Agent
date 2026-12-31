/** Builds one project source index off the main thread; the host posts `abort` to cancel it. */

import { parentPort, workerData } from 'node:worker_threads';
import { buildProjectIndex, type ProjectIndexBuildRequest } from '../project-intelligence/buildProjectIndex';

if (!parentPort) throw new Error('Project index worker requires a worker thread parent port.');
const port = parentPort;
const controller = new AbortController();
port.once('message', () => controller.abort());

buildProjectIndex(workerData as ProjectIndexBuildRequest, controller.signal).then(
  (result) => {
    port.postMessage({ result });
    port.close();
  },
  (error: unknown) => {
    port.postMessage({ error: error instanceof Error ? error.message : String(error) });
    port.close();
  },
);
