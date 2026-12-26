import { AppError } from '../types.ts'

export interface ClientKey {
  clientId: string
  clientSecret: string
  projectId: string
}

export const MAX_KEY_FILE_BYTES = 20_000
const CLIENT_ID = /^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/
const PROJECT_ID = /^[a-z][a-z0-9-]{4,62}$/
const PRINTABLE = /^[\x21-\x7e]{8,256}$/

/** Reads Google's "Download JSON" file. Error messages never contain file contents, because they hold the secret. */
export function parseKeyFile(text: string): ClientKey {
  if (Buffer.byteLength(text) > MAX_KEY_FILE_BYTES) throw new AppError('file-invalid', 'too large')
  let data: unknown
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new AppError('file-invalid', 'not JSON')
  }
  const root = (data ?? {}) as Record<string, unknown>
  if (root.web && !root.installed) throw new AppError('file-web-client')
  const body = (root.installed ?? {}) as Record<string, unknown>
  const { client_id: clientId, client_secret: clientSecret, project_id: projectId } = body
  if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) throw new AppError('file-invalid', 'client id')
  if (typeof clientSecret !== 'string' || !PRINTABLE.test(clientSecret)) throw new AppError('file-invalid', 'client secret')
  if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) throw new AppError('file-invalid', 'project id')
  return { clientId, clientSecret, projectId }
}

/**
 * The new project and its key get the app's name (undocumented `projectName`, checked on the live page 2026-12-25).
 * No `apis`: Google cannot turn YouTube on here and only shows a warning about it, so the app opens the Enable page later.
 */
export const SETUP_URL =
  'https://console.cloud.google.com/auth/overview/personal?clientType=desktop&projectName=ListSubscribe'

/** With several accounts in the browser, `email` opens the page as the one that owns the project. */
export const enableApiUrl = (projectId: string, email?: string) =>
  `https://console.cloud.google.com/flows/enableapi?apiid=youtube.googleapis.com&project=${encodeURIComponent(projectId)}${email ? `&authuser=${encodeURIComponent(email)}` : ''}`

/** Google's own page with the usage of today. */
export const usageUrl = (projectId: string, email?: string) =>
  `https://console.cloud.google.com/apis/api/youtube.googleapis.com/quotas?project=${encodeURIComponent(projectId)}${email ? `&authuser=${encodeURIComponent(email)}` : ''}`
