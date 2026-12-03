export interface Analysis {
  id: string;
  title: string;
  sourceType: string;
  sourceReference: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progress: number;
  createdAt: string;
}
export interface Finding {
  id: string;
  check: string;
  category: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  message: string;
  file?: string;
  location?: string;
  suggestedFix?: string;
  intentional: boolean;
}

const base = import.meta.env.VITE_API_URL ?? '';
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${base}${path}`, { credentials: 'include', headers: { 'Content-Type': 'application/json', ...init?.headers }, ...init });
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  return response.json() as Promise<T>;
}
export const getAnalyses = (page = 1, pageSize = 8) => request<{ items: Analysis[]; page: number; pageSize: number; total: number }>(`/api/analyses?page=${page}&pageSize=${pageSize}`);
export const getFindings = (id: string) => request<{ items: Finding[] }>(`/api/analyses/${id}/findings`);
export const createAnalysisBatch = (items: Array<{ title: string; sourceType: string; sourceReference: string }>) => request('/api/analyses/batch', { method: 'POST', body: JSON.stringify({ items }) });
export const markIntentional = (id: string, intentional: boolean) => request(`/api/findings/${id}/intentional`, { method: 'PATCH', body: JSON.stringify({ intentional }) });
