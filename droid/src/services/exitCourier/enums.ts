/** What an exit envelope asks the courier to deliver. */
export enum ExitEnvelopeKind {
  /** One HTTP POST, already serialized by its owner. */
  Http = 'http',
  /** Cloud sync requests the backend has not acknowledged. */
  CloudSync = 'cloud-sync',
  /** A child process tree still running when its owner exited. */
  Reap = 'reap',
}

/**
 * Where a spooled request goes. The courier resolves the URL and any
 * credential from its own configuration at delivery time, so a spool line
 * cannot point a credential at a host of its choosing, and an exiting
 * process never writes a credential to disk.
 */
export enum ExitDestination {
  /** Factory's web event ingest, with a bearer Factory auth token. */
  FactoryEvents = 'factory-events',
  /** Factory's trace ingest, with the Factory API headers. */
  FactoryTraces = 'factory-traces',
  /** Factory's own OTel collector, metrics leg. */
  FactoryMetrics = 'factory-metrics',
  /** The product-metrics collector. */
  ProductMetrics = 'product-metrics',
  /**
   * The customer collector, resolved as the customer telemetry client
   * resolves it: the organization's managed settings, else the environment.
   */
  CustomerTraces = 'customer-traces',
  CustomerMetrics = 'customer-metrics',
}

/** What a process that cannot write the spool asks the one that can. */
export enum ExitSpoolOperation {
  /** Seal these envelopes, starting a courier when any cannot wait. */
  Seal = 'seal',
  /** Start a courier for spools no courier holds. */
  DispatchOrphans = 'dispatch-orphans',
}

/** What became of one spooled envelope, as a courier reports it. */
export enum ExitDeliveryOutcome {
  Delivered = 'delivered',
  /** Too old, from another organization, or refused by the server. */
  Dropped = 'dropped',
  /** Undelivered at the courier's deadline and sealed for the next one. */
  Requeued = 'requeued',
  /** A cloud sync write a newer write to the same state replaced. */
  Superseded = 'superseded',
}
