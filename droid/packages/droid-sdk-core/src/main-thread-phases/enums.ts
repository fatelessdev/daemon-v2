export enum MainThreadPhase {
  /** JSON.parse, protocol decode, and structured clone of one daemon IPC frame. */
  DaemonFrameDecode = 'daemon_frame_decode',
  /** The frame's synchronous handlers, exclusive of nested phases. */
  DaemonFrameApply = 'daemon_frame_apply',
  /** Derived session-catalog rebuilds after an opened or available session change. */
  SessionCatalogSync = 'session_catalog_sync',
  /**
   * The microtask checkpoint that follows a daemon frame: React's sync-lane
   * renders of the frame's state updates and any promise continuations it
   * queued.
   */
  FrameFollowup = 'frame_followup',
  /**
   * MessagePort message tasks, through their microtask checkpoint; in the
   * renderer that is React's scheduler.
   */
  SchedulerTask = 'scheduler_task',
  /** `setTimeout` and `setInterval` callbacks, through their microtask checkpoint. */
  TimerTask = 'timer_task',
  /** `requestAnimationFrame` callbacks, through their microtask checkpoint. */
  AnimationFrame = 'animation_frame',
}
