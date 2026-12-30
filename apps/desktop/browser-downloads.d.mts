export type DownloadIdentity = { batch: string; candidateBatches?: string[] };
export type DownloadBatch = { batch: string; expected: number; missing: number; expired: false };
export class DownloadBatches {
  outstanding(page: object, control?: string, link?: { href: string; name?: string }): boolean;
  start(page: object, expected?: number, link?: { href: string; name?: string }, control?: string): string;
  pending(): boolean;
  started(page: object, opener?: object): boolean;
  status(): DownloadBatch[];
  receive(page: object, urls: string[], filename?: string, opener?: object): DownloadIdentity;
}
