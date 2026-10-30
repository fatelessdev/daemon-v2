/**
 * Payload encoding recorded in a Relay frame envelope.
 * Relay preserves this value while forwarding frames so the receiving endpoint
 * can reconstruct text directly or decode Base64-encoded binary data.
 */
export enum RelayFrameType {
  /** Envelope data contains the original text payload. */
  Text = 'text',
  /** Envelope data contains the binary payload encoded as Base64. */
  Binary = 'binary',
}

export enum RelayEnvelopeType {
  ClientConnected = 'client_connected',
  ClientDisconnected = 'client_disconnected',
  ClientFrame = 'client_frame',
  TunnelClientConnected = 'tunnel_client_connected',
  TunnelClientDisconnected = 'tunnel_client_disconnected',
  TunnelClientFrame = 'tunnel_client_frame',
}

export enum RelayAuthMethod {
  AUTHENTICATE = 'relay.authenticate',
}

export enum RelayControlType {
  Ping = 'relay.ping',
  Pong = 'relay.pong',
}

/** Lifecycle state exposed by the relay health endpoint. */
export enum RelayLifecycleState {
  Starting = 'starting',
  Serving = 'serving',
  Draining = 'draining',
  Stopped = 'stopped',
}
