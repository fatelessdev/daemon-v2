import { MissionAgentAttentionKind } from '@factory/common/session';

import {
  DaemonWorkingStateAction,
  MissionAgentChildStatusAction,
} from '@/services/mission-v2/enums';
import type { BackgroundChildActivity } from '@/services/task-invocations/types';

import type { MissionAgentAttention } from '@factory/common/session';

interface ChildActivityTransition {
  sessionId: string;
  activity: BackgroundChildActivity;
  now: number;
}

/**
 * SessionService-owned memory of what an agent published for its direct Task
 * children: while one runs after the agent's own turn ends, the agent reports
 * Running instead of Idle. A Missions 2.0 agent does so for the orchestrator's
 * roster and an automation run because its Idle ends the run
 * (`SessionService.publishesChildKeptStatus`). An automation run keeps a
 * second lane for the daemon that hosts it
 * (`SessionService.reportsChildrenToDaemon`), whose own-turn signals are the
 * working states the daemon is told rather than the hosted status posts,
 * which a run excluded from cloud sync never makes. Callers pass the
 * children's current activity, read from their tracker, and each method
 * returns the action for SessionService to execute through its status lanes;
 * nothing here posts.
 */
export class MissionAgentChildStatus {
  private children?: {
    sessionId: string;
    /** A child's permission wait, kept stable so repeats post nothing. */
    permission: MissionAgentAttention | null;
    /** Running was published for the children and no Idle has followed. */
    runningPublished: boolean;
    /** The server rejected a Running post the children still need. */
    runningRejected: boolean;
  };

  /** The session whose own agent turn is running. */
  private ownTurnSessionId: string | null = null;

  /**
   * The session whose host is closing or exiting; a late child change must not
   * publish Running after its final Idle.
   */
  private closedSessionId: string | null = null;

  /**
   * The session whose own turn the daemon was last told a working state of,
   * and no Idle since; children that start meanwhile report nothing, as the
   * daemon follows the turn's own states until it ends.
   */
  private daemonTurnSessionId: string | null = null;

  /**
   * The automation run whose Idle the daemon is spared, having been told
   * ExecutingTool in its place. The daemon finalizes the run, and starts what
   * chains onto it, on the Idle the run reports, so that Idle waits until no
   * direct child runs and no completion is owed (the gate the hosted status
   * follows); a working state the daemon is told meanwhile, or the host
   * closing, ends the hold instead.
   */
  private daemonIdleHeldFor: string | null = null;

  ownTurnStarted(sessionId: string): void {
    this.ownTurnSessionId = sessionId;
  }

  /** PublishRunning replaces the turn's Idle while a child still runs. */
  ownTurnEnded({
    sessionId,
    activity,
    now,
  }: ChildActivityTransition):
    | MissionAgentChildStatusAction.None
    | MissionAgentChildStatusAction.PublishRunning {
    this.ownTurnSessionId = null;
    if (sessionId === this.closedSessionId) {
      return MissionAgentChildStatusAction.None;
    }
    const { children } = this.recordActivity({ sessionId, activity, now });
    children.runningPublished = activity.running;
    children.runningRejected = false;
    return activity.running
      ? MissionAgentChildStatusAction.PublishRunning
      : MissionAgentChildStatusAction.None;
  }

  /**
   * During its own turn only a child's permission wait matters; once the turn
   * is idle, the first running child publishes Running and the last one to
   * stop publishes Idle. Repeating unchanged activity decides nothing, unless
   * the server rejected the last Running post.
   */
  childrenChanged({
    sessionId,
    activity,
    now,
  }: ChildActivityTransition): MissionAgentChildStatusAction {
    if (sessionId === this.closedSessionId) {
      return MissionAgentChildStatusAction.None;
    }
    const { children, permissionChanged } = this.recordActivity({
      sessionId,
      activity,
      now,
    });
    const ownTurnIdle = this.ownTurnSessionId !== sessionId;
    if (ownTurnIdle && !children.runningPublished) {
      children.runningPublished = activity.running;
      return activity.running
        ? MissionAgentChildStatusAction.PublishRunning
        : MissionAgentChildStatusAction.None;
    }
    if (ownTurnIdle && !activity.running) {
      children.runningPublished = false;
      children.runningRejected = false;
      return MissionAgentChildStatusAction.PublishIdle;
    }
    if (ownTurnIdle && children.runningRejected) {
      children.runningRejected = false;
      return MissionAgentChildStatusAction.PublishRunning;
    }
    return permissionChanged
      ? MissionAgentChildStatusAction.RepostAttention
      : MissionAgentChildStatusAction.None;
  }

  private recordActivity({
    sessionId,
    activity,
    now,
  }: ChildActivityTransition): {
    children: NonNullable<MissionAgentChildStatus['children']>;
    permissionChanged: boolean;
  } {
    const children =
      this.children?.sessionId === sessionId
        ? this.children
        : {
            sessionId,
            permission: null,
            runningPublished: false,
            runningRejected: false,
          };
    this.children = children;
    const permissionChanged =
      activity.waitingForPermission !== (children.permission !== null);
    if (permissionChanged) {
      children.permission = activity.waitingForPermission
        ? { kind: MissionAgentAttentionKind.Permission, since: now }
        : null;
    }
    return { children, permissionChanged };
  }

  /**
   * A Running post for the session failed. While children keep its idle turn
   * Running, the next change publishes again; an Idle stays owed regardless,
   * since an earlier Running may still stand on the server.
   */
  runningRejected(sessionId: string): void {
    const children = this.children;
    if (
      children?.sessionId === sessionId &&
      children.runningPublished &&
      this.ownTurnSessionId !== sessionId
    ) {
      children.runningRejected = true;
    }
  }

  /** A child's permission wait for the session, if one is pending. */
  childPermission(sessionId: string): MissionAgentAttention | null {
    return this.children?.sessionId === sessionId
      ? this.children.permission
      : null;
  }

  /**
   * Forgets the session's children; true when they kept it Running, so an
   * Idle is owed. A later change starts a new lifetime that publishes again.
   */
  release(sessionId: string): boolean {
    const children = this.children;
    if (children?.sessionId !== sessionId) {
      return false;
    }
    this.children = undefined;
    return children.runningPublished;
  }

  /**
   * The daemon is told a working state of the session's own turn, whose end
   * decides again; true when an Idle held before it was dropped, as it is no
   * longer owed.
   */
  daemonTurnStarted(sessionId: string): boolean {
    this.daemonTurnSessionId = sessionId;
    if (this.daemonIdleHeldFor !== sessionId) {
      return false;
    }
    this.daemonIdleHeldFor = null;
    return true;
  }

  /**
   * The daemon is about to be told the session's Idle: ReportExecutingTool
   * replaces it while a child runs, holding the Idle until the children
   * settle ({@link daemonChildrenChanged}), the daemon is told a working
   * state meanwhile ({@link daemonTurnStarted}), or the session's state is
   * dropped ({@link releaseDaemonIdle}).
   */
  daemonTurnEnded({
    sessionId,
    activity,
  }: Omit<ChildActivityTransition, 'now'>):
    | DaemonWorkingStateAction.None
    | DaemonWorkingStateAction.ReportExecutingTool {
    if (this.daemonTurnSessionId === sessionId) {
      this.daemonTurnSessionId = null;
    }
    if (sessionId === this.closedSessionId || !activity.running) {
      return DaemonWorkingStateAction.None;
    }
    this.daemonIdleHeldFor = sessionId;
    return DaemonWorkingStateAction.ReportExecutingTool;
  }

  /**
   * The session's children changed: the Idle held for them is reported once
   * they settle, and children that start while the session's own turn is
   * already idle (a background Script's Task calls, children recovered on a
   * load) report ExecutingTool, which holds the Idle from there.
   */
  daemonChildrenChanged({
    sessionId,
    activity,
  }: Omit<ChildActivityTransition, 'now'>): DaemonWorkingStateAction {
    if (sessionId === this.closedSessionId) {
      return DaemonWorkingStateAction.None;
    }
    if (this.daemonIdleHeldFor === sessionId) {
      if (activity.running) {
        return DaemonWorkingStateAction.None;
      }
      this.daemonIdleHeldFor = null;
      return DaemonWorkingStateAction.ReportIdle;
    }
    if (activity.running && this.daemonTurnSessionId !== sessionId) {
      this.daemonIdleHeldFor = sessionId;
      return DaemonWorkingStateAction.ReportExecutingTool;
    }
    return DaemonWorkingStateAction.None;
  }

  /** Whether the daemon was told ExecutingTool in place of the session's Idle. */
  isDaemonIdleHeld(sessionId: string): boolean {
    return this.daemonIdleHeldFor === sessionId;
  }

  /**
   * Forgets the Idle held for the session's children; true when one was, so
   * it is owed now, whatever the children still do.
   */
  releaseDaemonIdle(sessionId: string): boolean {
    if (this.daemonIdleHeldFor !== sessionId) {
      return false;
    }
    this.daemonIdleHeldFor = null;
    return true;
  }

  /** The session's host is closing or exiting; later child changes decide nothing. */
  closeSession(sessionId: string): void {
    this.closedSessionId = sessionId;
  }

  /**
   * A closed session publishes again once it is current after a switch, and
   * the daemon lane starts over: the session it followed is current no more.
   */
  currentSessionChanged(): void {
    this.closedSessionId = null;
    this.daemonTurnSessionId = null;
    this.daemonIdleHeldFor = null;
  }
}
