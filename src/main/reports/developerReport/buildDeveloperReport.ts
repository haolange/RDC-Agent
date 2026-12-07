import { collectDeveloperReportRecords, type DeveloperReportSources } from './collectDeveloperReportInput';
import { composeDeveloperReport } from './composeDeveloperReport';
import { readFigureImages, zipDeveloperReport } from './developerReportZip';
import type { AppLanguage } from '@shared/types/settings';

export interface DeveloperReportRequest {
  sessionId: string;
  artifactId: string;
  expectedHash: string;
  language: AppLanguage;
  generatedAt: string;
}

/** The developer report zip for one report version: its records collected, images verified, Markdown composed. */
export async function buildDeveloperReport(
  request: DeveloperReportRequest,
  sources: DeveloperReportSources,
): Promise<{ title: string; zip: Uint8Array }> {
  const { sessionId, artifactId, expectedHash, language, generatedAt } = request;
  const records = await collectDeveloperReportRecords(sessionId, artifactId, expectedHash, sources);
  const images = readFigureImages(sources.figures.resolver, sessionId, records.figures);
  const document = composeDeveloperReport({ ...records, language, generatedAt, images });
  return {
    title: records.report.record.title || records.report.manifest.title,
    zip: zipDeveloperReport(document, images),
  };
}
