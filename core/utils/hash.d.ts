/**
 * Type declarations for core/utils/hash.js
 * SHA-256 hashing utilities for VCN-BENCH artifact integrity verification.
 */

/**
 * Compute SHA-256 hash of a string or Buffer synchronously.
 * @param data - string or Buffer to hash
 * @returns lowercase hex string (64 chars)
 */
export function sha256(data: string | Buffer): string;

/**
 * Compute SHA-256 hash of a file asynchronously using a read stream.
 * @param filePath - absolute path to the file
 * @returns Promise resolving to lowercase hex string (64 chars)
 */
export function sha256File(filePath: string): Promise<string>;

/**
 * Compute SHA-256 hash of a JSON-serializable object (keys sorted, 2-space indent).
 * @param obj - any JSON-serializable object
 * @returns lowercase hex string (64 chars)
 */
export function sha256Json(obj: Record<string, unknown>): string;
