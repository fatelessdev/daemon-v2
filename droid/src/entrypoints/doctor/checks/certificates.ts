import path from 'path';

import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';

import {
  DiagnosticStatus,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import { DoctorCategory } from '@/entrypoints/doctor/enums';
import { CertificateCacheParseError } from '@/entrypoints/doctor/errors';
import { describeNetworkError } from '@/entrypoints/doctor/probe';
import { DoctorHost } from '@/entrypoints/doctor/services';
import type {
  DoctorHostService,
  TrustedCaCounts,
} from '@/entrypoints/doctor/types';
import { CertificateCacheSchema } from '@/utils/certificates/schemas';

const CERT_CACHE_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const CERT_CACHE_ID = 'certs.cache';
const CERT_CACHE_LABEL = 'System certificate cache';

type ExtraCertificateEnvVar = 'FACTORY_EXTRA_CA_CERTS' | 'NODE_EXTRA_CA_CERTS';

function countPemCertificates(content: string): number {
  return content.match(/-----BEGIN CERTIFICATE-----/g)?.length ?? 0;
}

function checkLoadedCertificateAuthorities({
  active,
  bundled,
}: TrustedCaCounts): DiagnosticResult {
  return {
    id: 'certs.loaded',
    category: DoctorCategory.Certificates,
    label: 'Trusted certificate authorities',
    status: active > 0 ? DiagnosticStatus.Pass : DiagnosticStatus.Warn,
    detail:
      active > 0
        ? `${active} CAs active (${bundled} bundled, plus system store and extras)`
        : 'no CA list was applied; TLS uses only the bundled defaults',
    remediation:
      active > 0
        ? undefined
        : 'System certificate loading did not run or failed. Re-run with FACTORY_DEBUG_CERTS=1 and check the CLI log for certificate errors.',
  };
}

const checkExtraCertificateEnvVar = Effect.fnUntraced(function* (
  host: DoctorHostService,
  name: ExtraCertificateEnvVar,
  rawValue: string | undefined
): Effect.fn.Return<DiagnosticResult> {
  const id =
    name === 'FACTORY_EXTRA_CA_CERTS'
      ? 'certs.factory-extra'
      : 'certs.node-extra';
  const base = { id, category: DoctorCategory.Certificates, label: name };
  const value = rawValue?.trim();
  if (!value) {
    return {
      ...base,
      status: DiagnosticStatus.Pass,
      detail: 'not set',
    } satisfies DiagnosticResult;
  }

  if (value.includes('-----BEGIN CERTIFICATE-----')) {
    const count = countPemCertificates(value);
    return {
      ...base,
      status: count > 0 ? DiagnosticStatus.Pass : DiagnosticStatus.Warn,
      detail: `inline PEM with ${count} certificate(s)`,
    } satisfies DiagnosticResult;
  }

  const files = yield* Effect.forEach(
    value.split(path.delimiter).filter(Boolean),
    (candidate) =>
      host.readTextFile(candidate).pipe(
        Effect.map((content) => ({
          candidate,
          count: countPemCertificates(content),
        })),
        Effect.catchTag('FileReadError', () =>
          Effect.succeed({ candidate, count: undefined })
        )
      ),
    { concurrency: 'unbounded' }
  );
  const count = files.reduce((total, file) => total + (file.count ?? 0), 0);
  const unreadable = files
    .filter((file) => file.count === undefined)
    .map((file) => file.candidate);

  if (count === 0) {
    return {
      ...base,
      status: DiagnosticStatus.Warn,
      detail: `set to ${value} but no certificates could be read${unreadable.length > 0 ? ` (unreadable: ${unreadable.join(', ')})` : ''}`,
      remediation:
        'Point this variable at a readable PEM file containing your proxy/appliance root CA.',
    } satisfies DiagnosticResult;
  }

  return {
    ...base,
    status: DiagnosticStatus.Pass,
    detail: `${count} certificate(s) loaded from ${value}`,
  } satisfies DiagnosticResult;
});

function checkTlsVerificationDisabled(
  rawValue: string | undefined
): DiagnosticResult {
  const value = rawValue?.trim();
  const disabled = value === '0';
  return {
    id: 'certs.reject-unauthorized',
    category: DoctorCategory.Certificates,
    label: 'NODE_TLS_REJECT_UNAUTHORIZED',
    status: disabled ? DiagnosticStatus.Warn : DiagnosticStatus.Pass,
    detail: value ? `set to ${value}` : 'not set',
    remediation: disabled
      ? 'TLS certificate verification is disabled process-wide, which is unsafe and hides the underlying certificate problem. Remove this variable and instead trust your proxy/appliance root CA via FACTORY_EXTRA_CA_CERTS.'
      : undefined,
  };
}

const checkCertificateCache = Effect.fnUntraced(
  function* (host: DoctorHostService, cachePath: string) {
    const content = yield* host.readTextFile(cachePath);
    const cache = yield* Effect.try({
      try: () => CertificateCacheSchema.parse(JSON.parse(content)),
      catch: (cause) =>
        new CertificateCacheParseError({ path: cachePath, cause }),
    });
    const ageMs = (yield* Clock.currentTimeMillis) - cache.timestamp;
    const ageHours = Math.round(ageMs / (60 * 60 * 1000));
    const isStale = ageMs > CERT_CACHE_STALE_AFTER_MS;
    return {
      id: CERT_CACHE_ID,
      category: DoctorCategory.Certificates,
      label: CERT_CACHE_LABEL,
      status: isStale ? DiagnosticStatus.Warn : DiagnosticStatus.Pass,
      detail: `${cache.certificates.length} certificates, cached ${ageHours}h ago at ${cachePath}`,
      remediation: isStale
        ? 'If your network appliance root CA changed recently, the cached system certificates may be stale. Delete this file to force re-extraction on next launch.'
        : undefined,
    } satisfies DiagnosticResult;
  },
  Effect.catchTags({
    FileReadError: (error) =>
      Effect.succeed<DiagnosticResult>(
        error.code === 'ENOENT'
          ? {
              id: CERT_CACHE_ID,
              category: DoctorCategory.Certificates,
              label: CERT_CACHE_LABEL,
              status: DiagnosticStatus.Skip,
              detail: `no cache file at ${error.path} (written after system certificates are first extracted)`,
            }
          : {
              id: CERT_CACHE_ID,
              category: DoctorCategory.Certificates,
              label: CERT_CACHE_LABEL,
              status: DiagnosticStatus.Warn,
              detail: `cache file at ${error.path} could not be read: ${describeNetworkError(error.cause)}`,
              remediation:
                'Check the file permissions and path, then rerun diagnostics.',
            }
      ),
    CertificateCacheParseError: (error) =>
      Effect.succeed<DiagnosticResult>({
        id: CERT_CACHE_ID,
        category: DoctorCategory.Certificates,
        label: CERT_CACHE_LABEL,
        status: DiagnosticStatus.Warn,
        detail: `cache file at ${error.path} is unreadable: ${describeNetworkError(error.cause)}`,
        remediation: 'Delete the file; it will be regenerated on next launch.',
      }),
  })
);

export const runCertificateChecks = Effect.fn('runCertificateChecks')(
  function* () {
    const host = yield* DoctorHost;
    const [env, info, trustedCaCounts] = yield* Effect.all([
      host.env,
      host.info,
      host.trustedCaCounts,
    ]);
    return yield* Effect.all(
      [
        Effect.succeed(checkLoadedCertificateAuthorities(trustedCaCounts)),
        checkExtraCertificateEnvVar(
          host,
          'FACTORY_EXTRA_CA_CERTS',
          env.FACTORY_EXTRA_CA_CERTS
        ),
        checkExtraCertificateEnvVar(
          host,
          'NODE_EXTRA_CA_CERTS',
          env.NODE_EXTRA_CA_CERTS
        ),
        Effect.succeed(
          checkTlsVerificationDisabled(env.NODE_TLS_REJECT_UNAUTHORIZED)
        ),
        checkCertificateCache(host, info.certificateCachePath),
      ],
      { concurrency: 'unbounded' }
    );
  }
);
