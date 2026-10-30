import { execFile } from 'child_process';

import { MetaError } from '@factory/logging/errors';

import { KeyringAccessError } from './errors';
import { KeyringFailureReason } from '../common/enums';

import type { CredentialsStorageConfig, KeytarModule } from '../common/types';

const SECURITY_PATH = '/usr/bin/security';
const SECURITY_TIMEOUT_MS = 10_000;

// `security` exits with the low byte of the Security framework OSStatus.
const ITEM_NOT_FOUND_EXIT_CODE = 44; // errSecItemNotFound (-25300)
const FAILURE_REASONS: ReadonlyMap<number, KeyringFailureReason> = new Map([
  [36, KeyringFailureReason.InteractionNotAllowed], // errSecInteractionNotAllowed (-25308)
  [51, KeyringFailureReason.AuthFailed], // errSecAuthFailed (-25293)
  [128, KeyringFailureReason.UserCanceled], // errSecUserCanceled (-128)
]);

interface SecurityCommand {
  args: string[];
  input?: string;
  errorMessage: string;
}

interface SecurityCliKeyringOptions {
  /**
   * Keychain file to operate on instead of the user's default search list.
   * Lets integration tests use a throwaway keychain.
   */
  keychain?: string;
}

function getExitCode(error: unknown): number | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'number'
    ? error.code
    : undefined;
}

/**
 * Prefer /usr/bin/security on macOS so binary signing identity does not enter
 * Keychain ACL evaluation across CLI, Desktop, and daemon. Honor injected
 * adapters and explicit opt-outs before selecting the platform default.
 */
export function shouldUseSecurityCliKeyring(
  config: CredentialsStorageConfig
): boolean {
  return (
    !config.disableKeyring &&
    (config.securityCliStorage != null ||
      (process.platform === 'darwin' &&
        config.securityCliStorage !== null &&
        !config.keyringStorage))
  );
}

export class SecurityCliKeyring implements KeytarModule {
  private readonly keychain: string | undefined;

  constructor(options: SecurityCliKeyringOptions = {}) {
    this.keychain = options.keychain;
  }

  async getPassword(service: string, account: string): Promise<string | null> {
    try {
      return (
        await this.execute({
          args: [
            'find-generic-password',
            '-s',
            service,
            '-a',
            account,
            '-w',
            ...(this.keychain ? [this.keychain] : []),
          ],
          errorMessage: 'Cannot read from the macOS Keychain',
        })
      ).replace(/\n$/, '');
    } catch (error) {
      if (
        error instanceof KeyringAccessError &&
        getExitCode(error.cause) === ITEM_NOT_FOUND_EXIT_CODE
      ) {
        return null;
      }
      throw error;
    }
  }

  async setPassword(
    service: string,
    account: string,
    password: string
  ): Promise<void> {
    const command = [
      'add-generic-password',
      '-s',
      this.quote(service),
      '-a',
      this.quote(account),
      '-w',
      this.quote(password),
      '-U',
      ...(this.keychain ? [this.quote(this.keychain)] : []),
    ].join(' ');

    await this.execute({
      args: ['-i'],
      input: `${command}\n`,
      errorMessage: 'Cannot write to the macOS Keychain',
    });
  }

  private execute({
    args,
    input,
    errorMessage,
  }: SecurityCommand): Promise<string> {
    return new Promise((resolve, reject) => {
      const process = execFile(
        SECURITY_PATH,
        args,
        { timeout: SECURITY_TIMEOUT_MS },
        (error, stdout) => {
          if (error) {
            const exitCode = getExitCode(error);
            reject(
              new KeyringAccessError(errorMessage, {
                cause: error,
                exitCode,
                reason:
                  (exitCode !== undefined && FAILURE_REASONS.get(exitCode)) ||
                  KeyringFailureReason.Unknown,
              })
            );
            return;
          }

          resolve(stdout);
        }
      );
      process.stdin?.end(input);
    });
  }

  private quote(value: string): string {
    if (/["\\\r\n\0]/.test(value)) {
      throw new MetaError(
        'Cannot write unsupported characters to the macOS Keychain'
      );
    }

    return `"${value}"`;
  }
}
