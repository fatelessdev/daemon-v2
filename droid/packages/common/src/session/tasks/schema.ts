import { z } from 'zod';

import {
  WorkstreamExperimentDirection,
  WorkstreamExperimentStatus,
  WorkstreamTaskStatus,
} from '../enums';

const LinkLabelSchema = z.string().optional();

/** Marks a field another link kind requires, so each known kind excludes the others. */
const OtherKind = z.never().optional();

/** A link to an agent session working on the task. */
export const WorkstreamTaskSessionLinkSchema = z
  .object({
    session_id: z.string().min(1),
    pr_url: OtherKind,
    document: OtherKind,
    url: OtherKind,
    experiment: OtherKind,
  })
  .passthrough();

/** A link to a pull request. */
export const WorkstreamTaskPrLinkSchema = z
  .object({
    pr_url: z.string().min(1),
    document: OtherKind,
    url: OtherKind,
    experiment: OtherKind,
  })
  .passthrough();

/** A link to a file in the shared space. */
export const WorkstreamTaskDocumentLinkSchema = z
  .object({
    document: z
      .object({ path: z.string().min(1), label: LinkLabelSchema })
      .passthrough(),
    url: OtherKind,
    experiment: OtherKind,
  })
  .passthrough();

/**
 * A link to an experiment of an autoresearch run, `experiments/<task-id>/<id>.json`
 * or `experiments/<id>.json`.
 */
export const WorkstreamTaskExperimentLinkSchema = z
  .object({
    session_id: OtherKind,
    pr_url: OtherKind,
    document: OtherKind,
    url: OtherKind,
    experiment: z
      .object({ path: z.string().min(1), label: LinkLabelSchema })
      .passthrough(),
  })
  .passthrough();

/** A link to any other page. */
export const WorkstreamTaskUrlLinkSchema = z
  .object({
    url: z
      .object({ url: z.string().min(1), label: LinkLabelSchema })
      .passthrough(),
    experiment: OtherKind,
  })
  .passthrough();

/**
 * Something the task points at: an agent session working on it, a pull
 * request, a file in the shared space, any other page, or an experiment. A
 * link of a kind this version doesn't know still reads, and a rewrite keeps
 * it.
 */
const WorkstreamTaskLinkSchema = z.union([
  WorkstreamTaskSessionLinkSchema,
  WorkstreamTaskPrLinkSchema,
  WorkstreamTaskDocumentLinkSchema,
  WorkstreamTaskUrlLinkSchema,
  WorkstreamTaskExperimentLinkSchema,
  z.record(z.string(), z.unknown()),
]);

/**
 * `tasks/<id>/task.json` in a mission's shared space. The orchestrator writes
 * it through the task tools and people edit it from the mission files view, so
 * the read carries no input limits, and unknown keys pass through so a rewrite
 * keeps fields a newer writer or a person added.
 */
export const WorkstreamTaskSchema = z
  .object({
    /** Also the task's folder name under `tasks/`. */
    id: z.string().min(1),
    title: z.string().trim().min(1),
    /** Free-form text about the work; absent until someone writes some. */
    notes: z.string().optional(),
    /**
     * A `WorkstreamTaskStatus` when the task tools wrote it. Any other value
     * still reads, so a status a newer writer adds, or a person types, does
     * not make the whole task unreadable.
     */
    status: z.union([z.nativeEnum(WorkstreamTaskStatus), z.string().min(1)]),
    /** ISO 8601. */
    created_at: z.string().min(1),
    /**
     * ISO 8601, set to now on create and on each write that changes the task.
     * Absent from records written before it existed.
     */
    updated_at: z.string().min(1).optional(),
    created_by_session_id: z.string().min(1).nullable().default(null),
    links: z.array(WorkstreamTaskLinkSchema).default([]),
    /**
     * The step of the work the task is at, such as `triage` or `review`,
     * which a workstream names for itself. The task tools write a string
     * matching `TASK_KEY_PATTERN` and never change the status with it. Not
     * checked on read, so a value typed by hand never makes the task
     * unreadable; readers ignore one that is not such a string.
     */
    stage: z
      .unknown()
      .optional()
      .describe(
        'The step of the work the task is at, such as triage or review: a letter or digit, then up to 63 letters, digits, _ or -'
      ),
    /**
     * Facts about the task that a workstream charts, such as a priority or a
     * repository. The task tools write a flat object of up to
     * `TASK_FIELDS_LIMITS.keys` names matching `TASK_KEY_PATTERN`, each a
     * string, a finite number, a boolean or a list of strings, and never
     * store `null` or an empty object. Not checked on read, like `stage`.
     */
    fields: z
      .unknown()
      .optional()
      .describe(
        'Facts about the task, such as a priority or a repository: an object of up to 24 names whose values are each a string, a number, a boolean or a list of strings'
      ),
    /**
     * The task's changes of status or stage made by the task tools, oldest
     * first: the status it was created with, then each change. The tools
     * write an entry as `{ from?, to, at, stage? }`: the status before
     * (absent on the entry a new task starts with), the status after, an ISO
     * 8601 time, and the stage after the change, `null` when the change
     * removed it. An entry without `stage` did not record one: CLIs from
     * before stages write none, and neither do the tools for a stage typed
     * by hand that they would refuse. An entry whose `from` equals its `to`
     * changed only the stage.
     * Absent from a task created before it existed; one that changes later
     * starts at that change. A status or stage typed into the file adds no
     * entry. The value is not checked on read, so nothing typed there makes
     * the task unreadable, and a rewrite keeps it: entries of any other shape
     * stay in the list, and the tools add nothing to a value that is not a
     * list.
     */
    status_history: z.unknown().optional(),
  })
  .passthrough();
export type WorkstreamTask = z.infer<typeof WorkstreamTaskSchema>;

const FiniteNumberSchema = z.number().finite();

/**
 * One measure of an experiment. Every experiment carries its own copy of the
 * definition (label, unit, direction, goal, limit, decimals, key); the
 * baseline's copy is the run's.
 */
const WorkstreamExperimentMetricSchema = z
  .object({
    label: z.string().trim().min(1),
    /** `usd` and `percent` format as money and percent; any other unit shows after the value. */
    unit: z.string().trim().min(1).optional(),
    /**
     * A `WorkstreamExperimentDirection` for a metric this version can judge.
     * Any other value still reads, so a direction a newer writer adds does not
     * make the whole experiment unreadable.
     */
    direction: z.union([
      z.nativeEnum(WorkstreamExperimentDirection),
      z.string().min(1),
    ]),
    baseline: FiniteNumberSchema.optional(),
    value: FiniteNumberSchema.optional(),
    /**
     * The change against the baseline: percentage points for a `percent`
     * metric, percent change for any other.
     */
    delta: FiniteNumberSchema.optional(),
    /** How far the value moves between repeats, in the metric's unit. */
    noise: FiniteNumberSchema.nonnegative().optional(),
    /** The value the run is trying to reach. */
    goal: FiniteNumberSchema.optional(),
    /** A bound every ranked result must hold: at most for `min`, at least for `max`. */
    limit: FiniteNumberSchema.optional(),
    /** Readers cap how many they show. */
    decimals: z.number().int().min(0).optional(),
    /** Key metrics are the list's columns and the chart's axes. */
    key: z.boolean().optional(),
  })
  .passthrough();

/**
 * `experiments/<task-id>/<id>.json` (or `experiments/<id>.json`) in a
 * workstream's shared folder: one experiment of
 * an autoresearch run, linked from the tasks it belongs to. Agents write it
 * with the shared-folder tools, so unknown keys pass through and a rewrite
 * keeps fields a newer writer added.
 */
export const WorkstreamExperimentSchema = z
  .object({
    /** Also the file's name under `experiments/`. */
    id: z.string().min(1),
    title: z.string().trim().min(1),
    /**
     * A `WorkstreamExperimentStatus` when this version knows it. Any other
     * value still reads, so a status a newer writer adds does not make the
     * whole experiment unreadable.
     */
    status: z.union([
      z.nativeEnum(WorkstreamExperimentStatus),
      z.string().min(1),
    ]),
    hypothesis: z.string().optional(),
    change: z.string().optional(),
    metrics: z.record(z.string().min(1), WorkstreamExperimentMetricSchema),
    /** What the experiment cost to run; a run's spend is the sum. */
    cost_usd: FiniteNumberSchema.nonnegative().optional(),
    /** Its place among the results that hold every limit; absent otherwise. */
    rank: z.number().int().positive().optional(),
    notes: z.string().optional(),
    links: z.array(WorkstreamTaskLinkSchema).default([]),
    /** ISO 8601. */
    created_at: z.string().min(1).optional(),
  })
  .passthrough();
export type WorkstreamExperiment = z.infer<typeof WorkstreamExperimentSchema>;
