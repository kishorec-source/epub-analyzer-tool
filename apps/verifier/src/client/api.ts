import type { Analysis, Finding, Page, Role, RuntimeObservationInput, User } from '../shared/contracts';

export class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  } catch (error) {
    if (error instanceof TypeError) throw new ApiError(0, 'Unable to reach the verifier API. Check that the API service is running, then retry.');
    throw error;
  }
  if (!response.ok) { const body = await response.json().catch(() => ({})); throw new ApiError(response.status, body.error ?? `Request failed (${response.status})`); }
  return response.status === 204 ? undefined as T : response.json();
}
export const api = {
  me: () => request<{ user: User }>('/api/me'),
  analyses: (page = 1) => request<Page<Analysis>>(`/api/analyses?page=${page}&pageSize=12`),
  analysis: (id: string) => request<Analysis>(`/api/analyses/${id}`),
  findings: (id: string, page = 1) => request<Page<Finding>>(`/api/analyses/${id}/findings?page=${page}&pageSize=20`),
  addRuntimeObservation: (id: string, body: RuntimeObservationInput) => request<Finding>(`/api/analyses/${id}/runtime-observations`, { method: 'POST', body: JSON.stringify(body) }),
  create: (body: unknown) => request<Analysis>('/api/analyses', { method: 'POST', body: JSON.stringify(body) }),
  deleteAnalysis: (id: string) => request<void>(`/api/analyses/${id}`, { method: 'DELETE' }),
  upload: (file: File) => request<Analysis>('/api/analyses/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/epub+zip', 'x-epub-filename': encodeURIComponent(file.name) },
    body: file,
  }),
  users: () => request<{ items: User[] }>('/api/users'),
  role: (id: string, role: Role) => request<User>(`/api/users/${id}/role`, { method: 'PATCH', body: JSON.stringify({ role }) }),
  logout: () => request<void>('/auth/logout', { method: 'POST' }),
};
