import type { FileHandle } from 'node:fs/promises';

// Closing a handle that was only read cannot lose data, and the descriptor is released either way.
// macOS SMB reports a server handle invalidated by a reconnect or a peer's rename as EBADF on close,
// after the read was already verified. That must not fail the work that read it.
export async function closeReadOnly(handle: FileHandle | undefined) {
    await handle?.close().catch(() => undefined);
}

// Closing a written handle can report that its data did not reach the volume. Keep that an error,
// and name the file so Session diagnostics says which write failed.
export async function closeWritten(handle: FileHandle, name: string) {
    try { await handle.close(); }
    catch (cause) { throw new Error(`Could not finish writing ${name}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }); }
}
