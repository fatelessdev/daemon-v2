import { exec } from 'child_process';
import fs from 'fs';
import https from 'https';
import path from 'path';
import tls from 'tls';
import { promisify } from 'util';

import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import {
  getFactoryChildCaBundlePath,
  getLegacyFactoryCaBundlePath,
  stripFactoryCaBundlesFromEnv,
} from '@factory/runtime/cli';
import { isMissingFileError } from '@factory/runtime/json-store';

import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { getCertificateThumbprint } from '@/utils/certificates/getCertificateThumbprint';
import { isValidCertificate } from '@/utils/certificates/isValidCertificate';
import { loadCachedCertificates } from '@/utils/certificates/loadCachedCertificates';
import { normalizeCertificate } from '@/utils/certificates/normalizeCertificate';
import {
  parseCertificates,
  parseExtraCaCertsValue,
} from '@/utils/certificates/parseCertificates';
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

const execAsync = promisify(exec);
const MAX_CERTIFICATE_COUNT = 4096;

/**
 * Execute PowerShell script using Windows shell fallback resolution.
 * @internal - Exported for testing
 */
async function executePowerShell(
  scriptBase64: string,
  timeout: number = 30000
): Promise<string> {
  const { stdout } = await withWindowsPowerShellFallback((powershellPath) =>
    execAsync(
      `${powershellPath} -NoProfile -NonInteractive -EncodedCommand ${scriptBase64}`,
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
        const { stdout } = await execAsync(
          `security find-certificate -a -p "${keychain}"`,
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

function deduplicateCertificates(certificates: string[]): string[] {
  const uniqueCertificates = new Map<string, string>();
  for (const certificate of certificates) {
    const normalized = normalizeCertificate(certificate);
    if (!uniqueCertificates.has(normalized)) {
      uniqueCertificates.set(normalized, certificate);
    }
  }
  return [...uniqueCertificates.values()];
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
    temporaryPath = `${bundlePath}.${process.pid}.${Date.now()}.tmp`;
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

export async function loadSystemCertificates(): Promise<void> {
  try {
    removeLegacyGeneratedCaBundle();

    const bundledCAs = tls.rootCertificates || [];
    const systemCAs = await extractSystemCertificates();

    // Load any user-provided extra CA certs from env vars
    const loadFromEnvValue = (envVar: string | undefined): string[] => {
      if (!envVar) return [];
      try {
        const extra = parseExtraCaCertsValue(envVar);
        if ('pem' in extra) return parseCertificates(extra.pem);
        const certificates: string[] = [];
        for (const candidate of extra.paths) {
          try {
            const content = fs.readFileSync(candidate, 'utf-8');
            certificates.push(...parseCertificates(content));
          } catch {
            // Ignore unreadable paths
          }
        }
        return certificates;
      } catch {
        // Ignore invalid env inputs
        return [];
      }
    };

    const nodeExtraCAs = loadFromEnvValue(process.env.NODE_EXTRA_CA_CERTS);
    const factoryExtraCAs = loadFromEnvValue(
      process.env.FACTORY_EXTRA_CA_CERTS
    );
    const extraCAs = [...nodeExtraCAs, ...factoryExtraCAs];

    const baseCAs = deduplicateCertificates([...bundledCAs, ...systemCAs]);
    const baseCaKeys = new Set(
      baseCAs.map((certificate) => normalizeCertificate(certificate))
    );
    const uniqueExtraCAs = deduplicateCertificates(extraCAs).filter(
      (certificate) => !baseCaKeys.has(normalizeCertificate(certificate))
    );
    const availableExtraSlots = Math.max(
      MAX_CERTIFICATE_COUNT - baseCAs.length,
      0
    );
    const allCAs = [
      ...baseCAs.slice(0, MAX_CERTIFICATE_COUNT),
      ...uniqueExtraCAs.slice(0, availableExtraSlots),
    ];
    const candidateCount = baseCAs.length + uniqueExtraCAs.length;
    if (candidateCount > MAX_CERTIFICATE_COUNT) {
      logWarn('Certificate bundle exceeds safe entry limit', {
        count: candidateCount,
        limit: MAX_CERTIFICATE_COUNT,
      });
    }
    writeFactoryChildCaBundle(
      deduplicateCertificates([...factoryExtraCAs, ...systemCAs]).slice(
        0,
        MAX_CERTIFICATE_COUNT
      )
    );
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
        extraCount: extraCAs.length,
      });
    }

    const originalCreateSecureContext = tls.createSecureContext;
    tls.createSecureContext = function (options = {}) {
      return originalCreateSecureContext({
        ...options,
        ca: 'ca' in options ? options.ca : allCAs,
      });
    };
    https.globalAgent.options.ca = allCAs;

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
            ca: hasCA ? (tlsOptions as { ca?: string | string[] }).ca : allCAs,
          },
        } satisfies BunRequestInit;
        return originalFetch(input, enhancedInit);
        // eslint-disable-next-line no-restricted-globals -- typeof reference to patch the global fetch with TLS options
      } as typeof fetch;
    }
  } catch (error) {
    logException(
      error instanceof Error ? error : new Error(String(error)),
      'Failed to load system certificates in CLI'
    );
  }
}
