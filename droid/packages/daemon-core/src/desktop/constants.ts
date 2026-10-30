/**
 * Contract with the Computer base image: `factory-desktop.service` (run as
 * factory-user through `/usr/local/bin/factory-desktop`) serves TigerVNC and
 * websockify on loopback. The image installs the unit disabled; the daemon
 * starts it on demand. Readiness is judged on the raw VNC port because the
 * desktop app tunnels RFB directly; websockify only serves browser noVNC.
 */
export const DESKTOP_SERVICE_UNIT = 'factory-desktop.service';
export const DESKTOP_HELPER_PATH = '/usr/local/bin/factory-desktop';
export const DESKTOP_HOST = '127.0.0.1';
export const DESKTOP_VNC_PORT = 5901;
export const DESKTOP_WEBSOCKET_PORT = 6080;
export const DESKTOP_WEBSOCKET_PATH = '/websockify';

/** Loopback ports whose relay tunnels carry a desktop viewer. */
export const DESKTOP_TUNNEL_PORTS: ReadonlySet<number> = new Set([
  DESKTOP_VNC_PORT,
  DESKTOP_WEBSOCKET_PORT,
]);

/** Upper bound for `daemon.desktop.ensure`, covering the start and port wait. */
export const DESKTOP_ENSURE_TIMEOUT_MS = 15_000;

export const DESKTOP_PORT_POLL_INTERVAL_MS = 250;
