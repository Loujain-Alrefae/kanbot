import axios, { type AxiosResponse } from "axios"
import { useAuthStore } from "@/store/auth.store"

const BASE_URL = import.meta.env.VITE_API_URL ?? "http://localhost:4000/api"
const DEFAULT_TIMEOUT_MS = 30_000
export const AI_REQUEST_TIMEOUT_MS = 75_000

export interface FieldDetail {
  path: string
  message: string
}

interface ErrorBody {
  error?: { code?: string; message?: string; details?: FieldDetail[] }
}

export class ApiError extends Error {
  status: number
  code: string
  details: FieldDetail[]
  retryAfterMs?: number

  constructor(status: number, code: string, message: string, details: FieldDetail[] = [], retryAfterMs?: number) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.code = code
    this.details = details
    this.retryAfterMs = retryAfterMs
  }
}

/* AuthProvider registers this so a 401 anywhere logs the user out (AUTH-6). */
let onUnauthorized: (() => void) | null = null
export function setUnauthorizedHandler(handler: (() => void) | null) {
  onUnauthorized = handler
}

/*
 * validateStatus always returns true so Axios never throws on HTTP status codes:
 * we keep the exact same status handling as before (ApiError, 401 handler).
 * Only real network failures and cancellations are thrown by Axios.
 */
const http = axios.create({
  baseURL: BASE_URL,
  validateStatus: () => true,
})

/* Same tolerance as before: a body that is not valid JSON becomes null. */
function parseJsonOrNull(raw: unknown): unknown {
  if (typeof raw !== "string") return raw
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

interface RequestOptions {
  method?: string
  body?: unknown
  signal?: AbortSignal
  /** Milliseconds before the request is given up. Defaults to 30 s. */
  timeout?: number
  authenticated?: boolean
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  const { token: currentToken, sessionVersion } = useAuthStore.getState()
  const token = options.authenticated === false ? null : currentToken
  if (token) headers.Authorization = `Bearer ${token}`

  let res: AxiosResponse<unknown>
  try {
    const cleanPath = path.startsWith("/") ? path.slice(1) : path

    res = await http.request<unknown>({
      url: cleanPath,
      method: options.method ?? "GET",
      headers,
      data: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
      transformResponse: [parseJsonOrNull],
      timeout: options.timeout ?? DEFAULT_TIMEOUT_MS,
    })
  }  catch (e) {
      if (axios.isCancel(e)) throw e
      if (token && useAuthStore.getState().sessionVersion !== sessionVersion) throw new axios.CanceledError()
      // A timeout is not "the server is down": say what really happened.
      if (axios.isAxiosError(e) && (e.code === "ECONNABORTED" || e.code === "ETIMEDOUT")) {
        throw new ApiError(0, "TIMEOUT", "The request took too long. Please try again.")
      }
      throw new ApiError(0, "NETWORK_ERROR", "Cannot reach the server. Is it running?")
    }

  if (token && useAuthStore.getState().sessionVersion !== sessionVersion) throw new axios.CanceledError()
  if (res.status === 204) return undefined as T

  const data: unknown = res.data

  if (res.status < 200 || res.status >= 300) {
    const err = (data as ErrorBody | null)?.error
    const apiError = new ApiError(
        res.status,
        err?.code ?? "UNKNOWN",
        err?.message ?? "Something went wrong. Please try again.",
        Array.isArray(err?.details) ? err.details : [],
        retryDelay(res.headers["retry-after"]),
    )
    // A 401 on login just means wrong credentials, not an expired session.
    const current = useAuthStore.getState()
    if (res.status === 401 && token && current.token === token && current.sessionVersion === sessionVersion) {
      current.clearSession()
      onUnauthorized?.()
    }
    throw apiError
  }

  return data as T
}

function retryDelay(value: unknown) {
    if (typeof value !== "string" || !value.trim()) return undefined
    const seconds = Number(value)
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()
    return Number.isFinite(delay) && delay > 0 ? delay : undefined
}

export const api = {
    get: <T>(path: string, signal?: AbortSignal) => request<T>(path, { signal }),
    post: <T>(path: string, body?: unknown, options?: Pick<RequestOptions, "timeout" | "signal" | "authenticated">) =>
          request<T>(path, { ...options, method: "POST", body }),
    patch: <T>(path: string, body?: unknown, signal?: AbortSignal) => request<T>(path, { method: "PATCH", body, signal }),
    put: <T>(path: string, body?: unknown) => request<T>(path, { method: "PUT", body }),
    delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
}

/* Turns server `details[]` into { fieldName: message } so forms can call setError. */
export function fieldErrors(err: unknown): Record<string, string> {
    if (!(err instanceof ApiError)) return {}
    return Object.fromEntries(err.details.map((d) => [d.path, d.message]))
}