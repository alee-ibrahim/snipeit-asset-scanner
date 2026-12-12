// Typed client for the Express API (server.js). Endpoints are unchanged from the vanilla app.

export interface Location { id: number; name: string; parent_id?: number | null }

export interface SnipeUser { first_name?: string; last_name?: string; username?: string; email?: string }

export interface Asset {
  id: number
  asset_tag: string
  name?: string | null
  serial?: string | null
  model?: { name?: string } | null
  location?: { id: number; name: string } | null
  custom_fields?: Record<string, { value?: string | null; field?: string } | null>
  status?: string
}

export type AuditStatus = 'match' | 'mismatch' | 'resolved'

export interface AuditRecord {
  id: number
  asset_id: number
  asset_tag: string
  asset_name: string | null
  sap_asset_number: string | null
  expected_location_name: string | null
  actual_location_name: string
  status: AuditStatus
  notes: string | null
  user_name: string | null
  snipeit_audit_posted: number
  created_at: string
  resolved_at: string | null
  resolved_by: string | null
}

export interface ManualAsset {
  id: number
  asset_number: string
  description: string
  notes: string | null
  photo_file: string | null
  photo_url: string | null
  location_id: number | null
  location_name: string | null
  user_name: string | null
  registered: number
  snipeit_asset_id: number | null
  snipeit_asset_tag: string | null
  snipeit_asset_name: string | null
  sap_asset_number: string | null
  expected_location_name: string | null
  audit_status: 'match' | 'mismatch' | null
  audit_id: number | null
  snipeit_audit_posted: number
  snipeit_photo_uploaded: number
  created_at: string
}

export interface SnipeAssetRow {
  id: number
  asset_tag: string
  name: string | null
  serial: string | null
  model: string | null
  category: string | null
  location: string | null
  assigned_to: string | null
  status: string | null
  sap_asset_number: string | null
  last_audit_date: string | null
  next_audit_date: string | null
}

export interface SnipeAssetsResponse {
  total: number
  never_audited: SnipeAssetRow[]
  not_audited_this_year: SnipeAssetRow[]
  audit_overdue: SnipeAssetRow[]
  all_assets: SnipeAssetRow[]
  cached: boolean
  cache_age: number
}

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, init)
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    const details = typeof body.details === 'string' ? body.details : undefined
    throw new ApiError(body.error || details || `Request failed (${res.status})`, res.status)
  }
  return res.json() as Promise<T>
}

const tokenHeaders = (token: string, json = false): HeadersInit => ({
  'X-API-Token': token,
  ...(json ? { 'Content-Type': 'application/json' } : {}),
})

// ---- Scanner ----
export const api = {
  user: (token: string) => request<SnipeUser>('/api/user', { headers: tokenHeaders(token) }),
  locations: (token: string) => request<Location[]>('/api/locations', { headers: tokenHeaders(token) }),
  assetById: (token: string, id: string) => request<Asset>(`/api/assets/${encodeURIComponent(id)}`, { headers: tokenHeaders(token) }),
  searchAsset: (token: string, query: string) =>
    request<Asset>(`/api/assets/search?query=${encodeURIComponent(query)}`, { headers: tokenHeaders(token) }),
  // The server resolves the user from the token and only returns their own records
  userAudits: (token: string) => request<AuditRecord[]>('/api/audits/mine', { headers: tokenHeaders(token) }),
  logAudit: (token: string, body: Record<string, unknown>) =>
    request<{ success: boolean; id: number; status: AuditStatus; snipeit_audit_posted: boolean }>('/api/audit', {
      method: 'POST', headers: tokenHeaders(token, true), body: JSON.stringify(body),
    }),
  saveManualAsset: (token: string, body: Record<string, unknown>) =>
    request<ManualAsset & { success: boolean }>('/api/manual-assets', {
      method: 'POST', headers: tokenHeaders(token, true), body: JSON.stringify(body),
    }),
  exportUserAudits: async (token: string) => {
    const res = await fetch('/api/audits/export/mine', { headers: tokenHeaders(token) })
    if (!res.ok) throw new ApiError('Export failed', res.status)
    return res.blob()
  },
}

// ---- Admin ----
// Admin auth is an httpOnly session cookie set by /api/admin/login (and /verify-otp); fetch sends it
// automatically on same-origin requests, so nothing secret is kept in JS.
const adminHeaders = (token?: string, json = false): HeadersInit => ({
  ...(token ? { 'X-Api-Token': token } : {}),
  ...(json ? { 'Content-Type': 'application/json' } : {}),
})

export interface AdminSession { authenticated: boolean; otp_enabled: boolean; otp_length: number }
export type AdminLoginResult =
  | { success: true; otp_required: false }
  | { success: true; otp_required: true; challenge: string; sent_to: string[]; expires_in: number; otp_length: number }

const postJson = <T,>(url: string, body: unknown) =>
  request<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

export const adminApi = {
  session: () => request<AdminSession>('/api/admin/session', { cache: 'no-store' }),
  login: (password: string) => postJson<AdminLoginResult>('/api/admin/login', { password }),
  verifyOtp: (challenge: string, code: string) => postJson<{ success: boolean }>('/api/admin/verify-otp', { challenge, code }),
  logout: () => postJson<{ success: boolean }>('/api/admin/logout', {}),
  audits: () => request<AuditRecord[]>('/api/audits'),
  deleteAudit: (id: number) => request<{ success: boolean }>(`/api/audits/${id}`, { method: 'DELETE' }),
  resolve: (token: string, ids: number[]) =>
    request<{ success: boolean; resolved: number; failed: number; errors: Array<{ id: number; error: unknown }> }>('/api/audits/resolve', {
      method: 'POST', headers: adminHeaders(token, true), body: JSON.stringify({ audit_ids: ids, resolved_by: 'Admin' }),
    }),
  manualAssets: () => request<ManualAsset[]>('/api/manual-assets'),
  deleteManualAsset: (id: number) => request<{ success: boolean }>(`/api/manual-assets/${id}`, { method: 'DELETE' }),
  snipeAssets: (token: string, refresh: boolean) =>
    request<SnipeAssetsResponse>(`/api/snipeit/assets${refresh ? '?refresh=true' : ''}`, { headers: adminHeaders(token) }),
  exportAll: async () => {
    const res = await fetch('/api/audits/export')
    if (!res.ok) throw new ApiError('Export failed', res.status)
    return res.blob()
  },
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}
