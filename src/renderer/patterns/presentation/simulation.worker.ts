import { sampleSimulation, type SimulationInput } from '@shared/utils/simulation';
self.onmessage = ({ data, ports }: MessageEvent<SimulationInput>) => {
  try {
    ports[0]!.postMessage(sampleSimulation(data));
  } catch {
    ports[0]!.postMessage(null);
  }
};
