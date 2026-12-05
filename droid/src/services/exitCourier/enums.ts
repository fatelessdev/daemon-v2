/** What an exit envelope asks the courier to deliver. */
export enum ExitEnvelopeKind {
  /** One HTTP POST to a Factory collector, already serialized by its owner. */
  Http = 'http',
  /**
   * One HTTP POST to the customer collector, sealed with what configured
   * that collector. A kind of its own, so a courier that knows no source to
   * check counts the line unparseable instead of delivering it.
   */
  CustomerHttp = 'customer-http',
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
   * The customer collector, resolved at delivery as a customer telemetry
   * client built then would resolve it: from the telemetry block of the
   * org settings the courier's process loads, or from the environment
   * alone when they hold none.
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

/** What a courier was still doing when its hard stop fired. */
export enum ExitCourierPhase {
  Delivery = 'delivery',
  /** Delivery returned, and the courier had not started to exit. */
  AfterDelivery = 'after-delivery',
}

/** What became of one spooled envelope, as a courier reports it. */
export enum ExitDeliveryOutcome {
  Delivered = 'delivered',
  /**
   * Too old, from another organization, refused by the server, Factory
   * telemetry that consent now denies, customer telemetry sealed under a
   * source that configures no usable collector in the courier's process, or
   * a reap of which nothing shows as the processes handed over.
   */
  Dropped = 'dropped',
  /** Undelivered at the courier's deadline and sealed for the next one. */
  Requeued = 'requeued',
  /** A cloud sync write a newer write to the same state replaced. */
  Superseded = 'superseded',
}
