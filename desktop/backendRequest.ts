import { AppError } from '../shared/errors';

const writeFreeReviews = new Set(['/api/library/reprocess/review', '/api/sync/review']);

export function isConnectionFailure(error: unknown) {
    return error instanceof AppError && (error.code === 'BACKEND_CONNECTION' || error.code === 'READ_TIMEOUT');
}

// Reads have a deadline. Mutations wait for a response rather than pretending a client timeout cancels a save.
export async function requestBackend<T = unknown>(baseURL: string | null, token: string, path: string,
    options: RequestInit = {}, fetcher: typeof fetch = fetch, readTimeoutMs = 15000): Promise<T> {
    if (!baseURL) throw new AppError('Backend is not ready.', 'BACKEND_UNAVAILABLE');
    const read = ['GET', 'HEAD'].includes((options.method ?? 'GET').toUpperCase());
    // A Reprocess or Export review issues a token, but never writes, moves or clears any files. Keep
    // the single request and allow large reviews to finish without a read deadline. A refused review
    // has a known outcome: nothing happened.
    const mutation = !read && !writeFreeReviews.has(path);
    const headers = new Headers(options.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    const deadline = read ? AbortSignal.timeout(readTimeoutMs) : undefined;
    const signal = deadline && options.signal ? AbortSignal.any([options.signal, deadline]) : deadline ?? options.signal;
    const send = () => fetcher(`${baseURL}${path}`, { ...options, headers, signal, redirect: 'error' });
    let response: Response;
    try {
        response = await send().catch(error => {
            // A stale loopback connection can fail before a response arrives. Both reads share one deadline.
            if (!read || signal?.aborted) throw error;
            return send();
        });
    } catch {
        throw new AppError(mutation
            ? 'The backend connection was lost. This operation may already have completed; its outcome is unknown.'
            : signal?.aborted ? 'The backend read timed out. Please try again.' : 'Could not contact the backend.',
        mutation ? 'MUTATION_OUTCOME_UNKNOWN' : signal?.aborted ? 'READ_TIMEOUT' : 'BACKEND_CONNECTION', mutation ? 'unknown' : 'failed');
    }
    let body: unknown;
    try { body = response.status === 204 ? undefined : await response.json(); }
    catch {
        throw new AppError('The backend returned an unreadable response.', 'INVALID_BACKEND_RESPONSE', mutation ? 'unknown' : 'failed', response.status);
    }
    if (!response.ok) {
        const data = body as { message?: unknown; code?: unknown } | null;
        const unknown = mutation && response.status >= 500;
        const message = typeof data?.message === 'string' ? data.message : `Backend request failed (${response.status}).`;
        throw new AppError(unknown ? `${message} This operation may already have completed; its outcome is unknown.` : message,
            typeof data?.code === 'string' ? data.code : `HTTP_${response.status}`, unknown ? 'unknown' : 'failed', response.status);
    }
    return body as T;
}
