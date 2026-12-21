/** Host-only snapshots for rendering a verified change and conditional undo. */
export interface TextChange {
  path: string;
  before: string | null;
  after: string | null;
}
export interface FileChangeView {
  files: TextChange[];
  status: 'applied' | 'undone' | 'partial';
  canUndo: boolean;
  reason?: string;
}
