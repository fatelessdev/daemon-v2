/**
 * The extra-CA variables Droid adds to its TLS trust. The CLI's certificate
 * loader, the desktop main process, and the Windows shell-environment probe
 * that hands them to the daemon read this one list.
 */
export const EXTRA_CA_ENV_VARS = [
  'NODE_EXTRA_CA_CERTS',
  'FACTORY_EXTRA_CA_CERTS',
] as const;
