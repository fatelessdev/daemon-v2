import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import https from 'https';
import path from 'path';
import tls from 'tls';
import { promisify } from 'util';

import {
  logException,
  logInfo,
  logWarn,
  logWarnOnce,
  Metrics,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  combineTrustedCertificates,
  EXTRA_CA_ENV_VARS,
  getFactoryChildCaBundlePath,
  getLegacyFactoryCaBundlePath,
  parseCertificates,
  parseExtraCaCertsValue,
  readExtraCaCertificates,
  stripFactoryCaBundlesFromEnv,
} from '@factory/runtime/cli';
import { isMissingFileError } from '@factory/runtime/json-store';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { getCertificateThumbprint } from '@/utils/certificates/getCertificateThumbprint';
import { isValidCertificate } from '@/utils/certificates/isValidCertificate';
import { loadCachedCertificates } from '@/utils/certificates/loadCachedCertificates';
import { saveCertificateCache } from '@/utils/certificates/saveCertificateCache';
import {
  getLinuxCertificateStores,
  getSystemCertificateStoreFingerprint,
} from '@/utils/certificates/systemCertificateStores';
import {
  MAC_SYSTEM_BUNDLE_FILE,
  MAC_SYSTEM_KEYCHAINS,
} from '@/utils/constants';
import { withWindowsPowerShellFallback } from '@/utils/windowsShell';

const execFileAsync = promisify(execFile);

/**
 * Execute PowerShell script using Windows shell fallback resolution.
 * @internal - Exported for testing
 */
async function executePowerShell(
  scriptBase64: string,
  timeout: number = 30000
): Promise<string> {
  const { stdout } = await withWindowsPowerShellFallback((powershellPath) =>
    execFileAsync(
      powershellPath,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', scriptBase64],
      { timeout, maxBuffer: 10 * 1024 * 1024 }
    )
  );
  return stdout;
}

/**
 * Extract system certificates from macOS Keychain
 */
async function extractSystemCertificatesForMac(): Promise<string[]> {
  const uniqueCerts = new Set<string>();

  try {
    const keychainPromises = MAC_SYSTEM_KEYCHAINS.map(async (keychain) => {
      try {
        const { stdout } = await execFileAsync(
          'security',
          ['find-certificate', '-a', '-p', keychain],
          { maxBuffer: 10 * 1024 * 1024 }
        );
        return stdout;
      } catch {
        return '';
      }
    });

    const outputs = await Promise.all(keychainPromises);
    for (const output of outputs) {
      if (output) {
        const certs = parseCertificates(output);
        certs.forEach((cert) => uniqueCerts.add(cert));
      }
    }
  } catch (error) {
    logWarn('Could not extract macOS Keychain certificates', {
      error: error instanceof Error ? error : String(error),
    });
  }

  // Also check /etc/ssl/cert.pem (common on macOS)
  try {
    if (fs.existsSync(MAC_SYSTEM_BUNDLE_FILE)) {
      const content = fs.readFileSync(MAC_SYSTEM_BUNDLE_FILE, 'utf-8');
      const certs = parseCertificates(content);
      certs.forEach((cert) => uniqueCerts.add(cert));
    }
  } catch (_error) {
    // File might not exist or be readable
  }

  return Array.from(uniqueCerts);
}

/**
 * Extract system certificates from Linux certificate stores
 */
async function extractSystemCertificatesForLinux(): Promise<string[]> {
  const uniqueCerts = new Set<string>();
  const { files: certFiles, directories: certDirs } =
    getLinuxCertificateStores();

  // Read certificate files
  for (const file of certFiles) {
    try {
      if (fs.existsSync(file)) {
        const content = fs.readFileSync(file, 'utf-8');
        const certs = parseCertificates(content);
        certs.forEach((cert) => uniqueCerts.add(cert));
      }
    } catch (_error) {
      // File might not be readable
    }
  }

  // Read certificate directories
  for (const dir of certDirs) {
    try {
      if (fs.existsSync(dir)) {
        const files = fs.readdirSync(dir);
        for (const file of files) {
          if (file.endsWith('.crt') || file.endsWith('.pem')) {
            try {
              const content = fs.readFileSync(`${dir}/${file}`, 'utf-8');
              const certs = parseCertificates(content);
              certs.forEach((cert) => uniqueCerts.add(cert));
            } catch (_error) {
              // File might not be readable
            }
          }
        }
      }
    } catch (_error) {
      // Directory might not be accessible
    }
  }

  return Array.from(uniqueCerts);
}

/**
 * Extract certificates from all Windows sources in a single PowerShell invocation.
 * Combines Cert:\ store and Registry extraction for performance.
 * This consolidates what was previously multiple separate PowerShell calls.
 */
async function extractAllWindowsCertificates(): Promise<string[]> {
  const script = `
    $certs = @()
    
    # ============================================
    # Extract from Cert:\\ stores (Root and CA)
    # LocalMachine covers system-wide trust; CurrentUser covers per-user
    # installs (e.g. Zscaler added without admin rights).
    # ============================================
    $certLocations = @('LocalMachine', 'CurrentUser')
    $certStores = @('Root', 'CA')
    foreach ($location in $certLocations) {
      foreach ($store in $certStores) {
        try {
          Get-ChildItem -Path "Cert:\\$location\\$store" -ErrorAction SilentlyContinue | ForEach-Object {
            try {
              $base64 = [System.Convert]::ToBase64String($_.Export('Cert'), 'InsertLineBreaks')
              $certs += $base64
            } catch {
              # Skip certificates that cannot be exported
            }
          }
        } catch {
          # Skip stores that cannot be accessed
        }
      }
    }
    
    # ============================================
    # Extract from Registry (HKLM Root, CA, AuthRoot)
    # ============================================
    $regStores = @('Root', 'CA', 'AuthRoot')
    $regBasePath = 'HKLM:\\Software\\Microsoft\\SystemCertificates'
    
    foreach ($store in $regStores) {
      $regPath = "$regBasePath\\$store\\Certificates"
      if (Test-Path $regPath) {
        Get-ChildItem $regPath -ErrorAction SilentlyContinue | ForEach-Object {
          try {
            $blob = (Get-ItemProperty -Path $_.PSPath -Name Blob -ErrorAction SilentlyContinue).Blob
            if ($blob) {
              $base64 = [System.Convert]::ToBase64String($blob, 'InsertLineBreaks')
              $certs += $base64
            }
          } catch {
            # Skip certificates that cannot be read
          }
        }
      }
    }
    
    # Output each cert separated by double newlines for parsing
    $certs -join "\`n\`n"
  `;

  const scriptBase64 = Buffer.from(script, 'utf16le').toString('base64');

  try {
    const stdout = await executePowerShell(scriptBase64, 30000);

    const certs: string[] = [];
    if (stdout?.trim()) {
      // Clean CLIXML wrapper if present
      let cleanOutput = stdout;
      if (stdout.includes('#< CLIXML') || stdout.includes('<Objs')) {
        const parts = stdout.split('</Objs>');
        if (parts.length > 1) {
          cleanOutput = parts[parts.length - 1];
        }
      }

      const base64Blocks = cleanOutput.trim().split(/\r?\n\r?\n+/);

      for (const block of base64Blocks) {
        const cleanBlock = block.trim();
        // Skip PowerShell prompts, XML tags, empty content
        if (
          cleanBlock &&
          !cleanBlock.startsWith('PS ') &&
          !cleanBlock.startsWith('#<') &&
          !cleanBlock.includes('<')
        ) {
          const normalized = cleanBlock.replace(/\s+/g, '');

          // Validate base64 and minimum length
          if (normalized.length > 50 && /^[A-Za-z0-9+/=]+$/.test(normalized)) {
            const formatted =
              normalized.match(/.{1,64}/g)?.join('\n') ?? normalized;
            const pemCert = `-----BEGIN CERTIFICATE-----\n${formatted}\n-----END CERTIFICATE-----`;

            if (isValidCertificate(pemCert)) {
              certs.push(pemCert);
            }
          }
        }
      }
    }

    return certs;
  } catch (error) {
    logWarn('Failed to extract Windows certificates', {
      error: error instanceof Error ? error : String(error),
    });
    return [];
  }
}

/**
 * Extract system certificates from Windows certificate store
 */
async function extractSystemCertificatesForWindows(): Promise<string[]> {
  return extractAllWindowsCertificates();
}

/**
 * Extract system certificates from platform-specific stores (no caching)
 */
async function extractSystemCertificatesForPlatform(): Promise<string[]> {
  if (process.platform === 'darwin') {
    return extractSystemCertificatesForMac();
  }
  if (process.platform === 'linux') {
    return extractSystemCertificatesForLinux();
  }
  if (process.platform === 'win32') {
    return extractSystemCertificatesForWindows();
  }

  return [];
}

/**
 * Extract system certificates from platform-specific stores with caching.
 * The cache is keyed on a stat fingerprint of the system stores, so a warm
 * hit costs a handful of stat calls and no subprocesses:
 * - If the store fingerprint matches the cached one, use cached certificates
 * - If it differs, re-extract certificates (handles added/removed/replaced certificates)
 * - Where stores cannot be fingerprinted (Windows), the 7-day TTL bounds the cache
 * - Empty results are also cached to avoid repeated slow extraction
 */
async function extractSystemCertificates(): Promise<string[]> {
  // Taken before extraction so a store that changes mid-extraction is seen
  // as changed on the next start instead of being cached as current.
  const storeFingerprint = getSystemCertificateStoreFingerprint();

  const cachedCerts = await loadCachedCertificates(storeFingerprint);
  if (cachedCerts !== null) {
    Metrics.addToCounter(Metric.CLI_STARTUP_CERTIFICATE_CACHE_COUNT, 1, {
      cacheStatus: 'hit',
      outcome:
        storeFingerprint === null
          ? 'fingerprint-unavailable'
          : 'fingerprint-match',
    });
    return cachedCerts;
  }

  Metrics.addToCounter(Metric.CLI_STARTUP_CERTIFICATE_CACHE_COUNT, 1, {
    cacheStatus: 'miss',
    outcome:
      storeFingerprint === null
        ? 'fingerprint-unavailable'
        : 'fingerprint-mismatch',
  });

  const extractionStart = performance.now();
  const freshCerts = await extractSystemCertificatesForPlatform();
  Metrics.addToCounter(
    Metric.CLI_STARTUP_CERTIFICATE_EXTRACTION_LATENCY,
    performance.now() - extractionStart,
    {
      outcome: freshCerts.length > 0 ? 'success' : 'empty',
    }
  );
  await saveCertificateCache(freshCerts, storeFingerprint);

  return freshCerts;
}

/**
 * When FACTORY_DEBUG_CERTS is set, log the loaded CA counts and SHA-1
 * thumbprints so corporate-proxy certificates (e.g. Zscaler) can be confirmed
 * as trusted. If the env var holds a 40-hex thumbprint, also log a presence
 * check for that specific certificate. Hashing every CA is only done in this
 * opt-in debug path to avoid startup cost.
 */
function logLoadedCertificateThumbprints(args: {
  allCAs: string[];
  bundledCount: number;
  systemCount: number;
  extraCount: number;
}): void {
  const { allCAs, bundledCount, systemCount, extraCount } = args;

  const thumbprints = allCAs
    .map(getCertificateThumbprint)
    .filter((thumbprint): thumbprint is string => thumbprint !== null);

  logInfo('Loaded CA certificates', {
    value: `total=${allCAs.length} bundled=${bundledCount} system=${systemCount} extra=${extraCount} thumbprints=${thumbprints.length}`,
  });

  const target = process.env.FACTORY_DEBUG_CERTS?.trim().toUpperCase();
  if (target && /^[0-9A-F]{40}$/.test(target)) {
    logInfo('CA certificate thumbprint presence check', {
      value: `${target} present=${thumbprints.includes(target)}`,
    });
  }

  logInfo('Loaded CA certificate thumbprints (SHA-1)', {
    value: thumbprints.join(','),
  });
}

function removeLegacyGeneratedCaBundle(): void {
  const originalNodeExtraCaCerts = process.env.NODE_EXTRA_CA_CERTS;
  const sanitizedEnv = stripFactoryCaBundlesFromEnv(process.env);
  if (sanitizedEnv.NODE_EXTRA_CA_CERTS === undefined) {
    getOwnedProcessHost().setEnv('NODE_EXTRA_CA_CERTS', undefined);
  } else {
    getOwnedProcessHost().setEnv(
      'NODE_EXTRA_CA_CERTS',
      sanitizedEnv.NODE_EXTRA_CA_CERTS
    );
  }

  if (originalNodeExtraCaCerts !== sanitizedEnv.NODE_EXTRA_CA_CERTS) {
    logWarn('Removed Factory-generated CA bundle from process environment');
  }

  try {
    fs.rmSync(getLegacyFactoryCaBundlePath(), { force: true });
  } catch (error) {
    logWarn('Failed to remove legacy generated CA bundle', { cause: error });
  }
}

function readFactoryChildCaBundle(bundlePath: string): string | undefined {
  try {
    return fs.readFileSync(bundlePath, 'utf-8');
  } catch (error) {
    if (isMissingFileError(error, bundlePath)) return undefined;
    throw error;
  }
}

function writeFactoryChildCaBundle(certificates: string[]): void {
  const bundlePath = getFactoryChildCaBundlePath();
  let temporaryPath: string | undefined;
  try {
    if (certificates.length === 0) {
      fs.rmSync(bundlePath, { force: true });
      return;
    }

    // Comparing against the bundle on disk (rather than trusting a cache
    // hit) keeps a deleted or externally edited bundle restored while
    // sparing the write and rename on every unchanged start.
    const bundle = certificates.join('\n');
    if (readFactoryChildCaBundle(bundlePath) === bundle) {
      return;
    }

    const bundleDirectory = path.dirname(bundlePath);
    fs.mkdirSync(bundleDirectory, { recursive: true, mode: 0o700 });
    // Unique per write: worker threads share the pid and can write in the
    // same millisecond.
    temporaryPath = `${bundlePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temporaryPath, bundle, {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(temporaryPath, bundlePath);
    temporaryPath = undefined;
  } catch (error) {
    logWarn('Failed to write child CA bundle', { cause: error });
  } finally {
    if (temporaryPath) {
      try {
        fs.rmSync(temporaryPath, { force: true });
      } catch {
        // Best-effort cleanup for a failed atomic write.
      }
    }
  }
}

/**
 * How often, at most, a TLS connection rechecks the extra-CA files. Bounds the
 * cost to one stat per file per interval while a replaced file still takes
 * effect within a second.
 */
const EXTRA_CA_RECHECK_INTERVAL_MS = 1_000;

interface CertificateTrust {
  bundledCAs: readonly string[];
  systemCAs: string[];
  allCAs: string[];
  extraCount: number;
  // Undefined when an input could not be checked, so the next complete check
  // rebuilds the list.
  extraSourceSignature: string | undefined;
}

let currentTrust: CertificateTrust | undefined;
let lastExtraSourceCheckAt = 0;
// Every list this module handed out, so a CA list it set on an agent is
// recognized as its own (and replaced on reload) rather than as a caller's
// explicit override.
const issuedTrustLists = new WeakSet<object>();
// A late session ticket still belongs to the trust used for its handshake,
// not whichever list happens to be current when the ticket arrives.
const sessionTrustLists = new WeakMap<Buffer, string[]>();

/**
 * Identifies the current extra-CA inputs: both variables and, for path
 * lists, each file's identity, size, and modification and status-change
 * times. An atomic replacement changes the inode, so a rewrite of the same
 * size is still seen, and the status-change time catches a chmod or chown
 * that makes an unreadable file readable. Undefined when a path cannot be
 * checked (other than not existing), such as a permission error on a parent.
 */
function getExtraSourceSignature(): string | undefined {
  const values = EXTRA_CA_ENV_VARS.map((name) => process.env[name] ?? '');
  const parts = [...values];
  for (const value of values) {
    if (!value) continue;
    const extra = parseExtraCaCertsValue(value);
    if (!('paths' in extra)) continue;
    for (const candidate of extra.paths) {
      let stats: fs.Stats | undefined;
      try {
        stats = fs.statSync(candidate, { throwIfNoEntry: false });
      } catch (error) {
        logWarnOnce(
          'extra-ca-source-check-failed',
          'Could not check extra CA certificate source',
          { reason: getErrorKind(error) }
        );
        return undefined;
      }
      parts.push(
        stats === undefined
          ? `${candidate}:missing`
          : `${candidate}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
      );
    }
  }
  return parts.join('\0');
}

function buildCertificateTrust(
  bundledCAs: readonly string[],
  systemCAs: string[],
  extraSourceSignature: string | undefined
): CertificateTrust {
  const nodeExtraCAs = readExtraCaCertificates(process.env.NODE_EXTRA_CA_CERTS);
  const factoryExtraCAs = readExtraCaCertificates(
    process.env.FACTORY_EXTRA_CA_CERTS
  );
  const extraCAs = [...nodeExtraCAs, ...factoryExtraCAs];

  const allCAs = combineTrustedCertificates([
    ...bundledCAs,
    ...systemCAs,
    ...extraCAs,
  ]);
  issuedTrustLists.add(allCAs);
  // A subset of the list above, which already warned if the cap cut it.
  writeFactoryChildCaBundle(
    combineTrustedCertificates([...factoryExtraCAs, ...systemCAs], {
      warnOverLimit: false,
    })
  );
  return {
    bundledCAs,
    systemCAs,
    allCAs,
    extraCount: extraCAs.length,
    extraSourceSignature,
  };
}

/**
 * The CA list for a new TLS connection. Rebuilds it when an extra-CA file
 * changed since the last check, so a long-running daemon trusts a rotated
 * customer CA on its next connection, such as a Relay reconnect, without a
 * restart. System and bundled roots are not re-read. While an input cannot be
 * checked, it keeps the current list and checks again next interval.
 */
function getTrustedCertificates(): string[] {
  const current = currentTrust;
  if (!current) {
    throw new MetaError(
      'Certificate trust was read before loadSystemCertificates set it'
    );
  }
  const now = Date.now();
  if (now - lastExtraSourceCheckAt < EXTRA_CA_RECHECK_INTERVAL_MS) {
    return current.allCAs;
  }
  lastExtraSourceCheckAt = now;
  try {
    const signature = getExtraSourceSignature();
    if (signature === undefined || signature === current.extraSourceSignature) {
      return current.allCAs;
    }
    const reloaded = buildCertificateTrust(
      current.bundledCAs,
      current.systemCAs,
      signature
    );
    currentTrust = reloaded;
    https.globalAgent.options.ca = reloaded.allCAs;
    logInfo('Reloaded extra CA certificates', {
      count: reloaded.extraCount,
    });
    return reloaded.allCAs;
  } catch (error) {
    logWarn('Failed to reload extra CA certificates', { cause: error });
    return current.allCAs;
  }
}

/**
 * The current CA list, for callers that must pass it on each connection.
 * Under Bun, the builtin `ws` package bypasses both the patched
 * `tls.connect` and the wrapped global `WebSocket`, so neither applies this
 * trust to it. Undefined before {@link loadSystemCertificates} has run.
 */
export function getLoadedTrustedCertificates(): string[] | undefined {
  return currentTrust ? getTrustedCertificates() : undefined;
}

function isCallerCaOverride(ca: unknown): boolean {
  return !(typeof ca === 'object' && ca !== null && issuedTrustLists.has(ca));
}

/** Bun's WebSocket constructor options; the DOM type only accepts protocols. */
interface BunWebSocketOptions {
  protocols?: string | string[];
  tls?: Record<string, unknown>;
  [key: string]: unknown;
}

function withTrustedWebSocketTls(
  protocolsOrOptions: string | string[] | BunWebSocketOptions | undefined
): BunWebSocketOptions {
  const options: BunWebSocketOptions =
    typeof protocolsOrOptions === 'string' || Array.isArray(protocolsOrOptions)
      ? { protocols: protocolsOrOptions }
      : { ...protocolsOrOptions };
  const tlsOptions = options.tls ?? {};
  return {
    ...options,
    tls: {
      ...tlsOptions,
      ca:
        'ca' in tlsOptions && isCallerCaOverride(tlsOptions.ca)
          ? tlsOptions.ca
          : getTrustedCertificates(),
    },
  };
}

/**
 * Bun's native WebSocket client verifies TLS itself, outside node:tls and
 * fetch, so it sees these certificates only through its own tls option.
 */
function trustingWebSocket(BunWebSocket: typeof WebSocket): typeof WebSocket {
  return class TrustedWebSocket extends BunWebSocket {
    constructor(
      url: string | URL,
      protocolsOrOptions?: string | string[] | BunWebSocketOptions
    ) {
      // @ts-expect-error -- Bun's WebSocket accepts an options object; the DOM type only accepts protocols
      super(url, withTrustedWebSocketTls(protocolsOrOptions));
    }
  };
}

export async function loadSystemCertificates(): Promise<void> {
  try {
    removeLegacyGeneratedCaBundle();

    const bundledCAs = tls.rootCertificates || [];
    const systemCAs = await extractSystemCertificates();

    // Taken before reading, so a file replaced mid-read is reloaded later.
    const extraSourceSignature = getExtraSourceSignature();
    const trust = buildCertificateTrust(
      bundledCAs,
      systemCAs,
      extraSourceSignature
    );
    currentTrust = trust;
    lastExtraSourceCheckAt = Date.now();
    const { allCAs } = trust;
    Metrics.addToCounter(
      Metric.CLI_STARTUP_CERTIFICATE_LOADED_COUNT,
      allCAs.length,
      {
        count: systemCAs.length,
      }
    );

    if (process.env.FACTORY_DEBUG_CERTS) {
      logLoadedCertificateThumbprints({
        allCAs,
        bundledCount: bundledCAs.length,
        systemCount: systemCAs.length,
        extraCount: trust.extraCount,
      });
    }

    const originalCreateSecureContext = tls.createSecureContext;
    tls.createSecureContext = function (options = {}) {
      return originalCreateSecureContext({
        ...options,
        ca:
          'ca' in options && isCallerCaOverride(options.ca)
            ? options.ca
            : getTrustedCertificates(),
      });
    };
    https.globalAgent.options.ca = allCAs;

    const originalConnect = tls.connect;
    tls.connect = function (
      ...args: (
        | Parameters<typeof tls.connect>[0]
        | number
        | string
        | (() => void)
        | undefined
      )[]
    ) {
      // Normalize the options, port/options, and port/host/options overloads.
      const options: Parameters<typeof tls.connect>[0] = {
        ...args.find((arg) => typeof arg === 'object' && arg !== null),
      };
      if (typeof args[0] === 'number') options.port = args[0];
      if (typeof args[0] === 'string') options.path = args[0];
      if (typeof args[1] === 'string') options.host = args[1];
      const callback = args.find((arg) => typeof arg === 'function');
      if (
        options.secureContext ||
        ('ca' in options && isCallerCaOverride(options.ca))
      ) {
        return originalConnect(options, callback);
      }

      const certificates = getTrustedCertificates();
      // HTTPS agents and native fetch/WebSocket cache session tickets before
      // creating the context. Resumption skips certificate verification, so
      // only reuse tickets issued under this exact trust list.
      const socket = originalConnect(
        {
          ...options,
          ca: certificates,
          session:
            options.session &&
            sessionTrustLists.get(options.session) === certificates
              ? options.session
              : undefined,
        },
        callback
      );
      socket.on('session', (session: Buffer) => {
        sessionTrustLists.set(session, certificates);
      });
      return socket;
    };

    // Configure Bun fetch for bundle and development modes.
    if (typeof globalThis.fetch !== 'undefined') {
      const originalFetch = globalThis.fetch;

      // Type for Bun's extended RequestInit with TLS options
      type BunRequestInit = RequestInit & {
        tls?: {
          ca?: string | string[];
          [key: string]: unknown;
        };
      };

      globalThis.fetch = function (
        input: RequestInfo | URL,
        init?: RequestInit
      ): Promise<Response> {
        // Inject TLS options for Bun's fetch
        const bunInit = init as BunRequestInit | undefined;
        const tlsOptions: Record<string, unknown> = bunInit?.tls ?? {};
        const hasCA = Object.prototype.hasOwnProperty.call(tlsOptions, 'ca');
        const enhancedInit = {
          ...init,
          tls: {
            ...tlsOptions,
            // Only fall back when 'ca' is not present; allow empty arrays/strings as explicit overrides
            ca: hasCA
              ? (tlsOptions as { ca?: string | string[] }).ca
              : getTrustedCertificates(),
          },
        } satisfies BunRequestInit;
        return originalFetch(input, enhancedInit);
        // eslint-disable-next-line no-restricted-globals -- typeof reference to patch the global fetch with TLS options
      } as typeof fetch;
    }

    if (
      typeof Bun !== 'undefined' &&
      typeof globalThis.WebSocket !== 'undefined'
    ) {
      globalThis.WebSocket = trustingWebSocket(globalThis.WebSocket);
    }
  } catch (error) {
    logException(
      error instanceof Error ? error : new Error(String(error)),
      'Failed to load system certificates in CLI'
    );
  }
}
