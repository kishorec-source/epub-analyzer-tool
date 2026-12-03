export type Role = 'admin' | 'editor' | 'support' | 'viewer';
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type AnalysisStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface Finding {
  id: string;
  bookId: string;
  check: string;
  severity: Severity;
  category: string;
  message: string;
  file?: string;
  location?: string;
  suggestedFix?: string;
}

export interface BookReport {
  id: string;
  title: string;
  source: string;
  status: AnalysisStatus;
  progress: number;
  checks: number;
  findings: Finding[];
  createdAt: string;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}
