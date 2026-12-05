/** Git output larger than its reader can hold. */
export class ScanLimitExceededError extends Error {
  override readonly name = 'ScanLimitExceededError';
}
