import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import {
  HookSettings,
  HookSettingsIssueOutcome,
} from '@factory/common/settings';
import { DroidHookEventSchema } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors';
import {
  expandPluginEnvVars,
  toClassifiedError,
  toCmdPluginEnvVars,
} from '@factory/utils/settings';

import { fileExists } from '../../frontmatter/src';
import { parseJsoncText } from '../../settings/src/jsonc';
import {
  formatJsonPath,
  parseHookSettings,
  parseHookSettingsFile,
} from '../../settings/src/SettingsParsing';
import {
  arePathsEqual,
  isPathDescendant,
} from '../../shell/src/path-comparison';
import { FACTORY_PLUGIN_DIR } from './constants';

import type { HookSettingsParseResult } from '../../settings/src/types';
import type { PluginPaths } from '@factory/common/cli';

const HOOKS_DIR = 'hooks';
const HOOKS_FILE = 'hooks.json';
const MANIFEST_FILE = path.join(FACTORY_PLUGIN_DIR, 'plugin.json');

// JSON never holds `undefined`, so this matches a key that is present.
const PresentValueSchema = z.unknown().refine((value) => value !== undefined);

/** Claude Code wrapper format: { "description": "...", "hooks": {...} } */
const HooksEnvelopeSchema = z.object({ hooks: PresentValueSchema });
const HookEventMapSchema = z.record(z.string(), z.unknown());
const ManifestHookEntryListSchema = z.array(z.unknown());
const MatcherGroupListSchema = z.array(z.unknown());
const FlatHookItemSchema = z.object({
  type: PresentValueSchema,
  hooks: z.undefined(),
});

/**
 * Claude Code also accepts flat command items ({ type, command }) where Droid
 * nests commands under a group's `hooks`. Each flat item becomes its own group,
 * so a broken item is reported by itself; every other key and item passes
 * through unchanged for per-entry admission.
 */
function nestFlatHookItems(document: unknown): unknown {
  const events = HookEventMapSchema.safeParse(document);
  if (!events.success) return document;
  return Object.fromEntries(
    Object.entries(events.data).map(([key, configs]) => {
      const groups = MatcherGroupListSchema.safeParse(configs);
      return [
        key,
        groups.success
          ? groups.data.map((item) =>
              FlatHookItemSchema.safeParse(item).success
                ? { hooks: [item] }
                : item
            )
          : configs,
      ];
    })
  );
}

/**
 * Tags each hook with its plugin id (`<name>@<marketplace>`), which keeps a
 * plugin's copy of a handler separate, and attaches the plugin's paths;
 * HookService exports them to the hook's process as the plugin variables and
 * substitutes exec-form (`args`) text in one pass. Only event keys are
 * carried: a plugin contributes handlers, never the `hooksDisabled` /
 * `showHookOutput` preferences of the user's own levels.
 *
 * A POSIX shell-form command gets each path inserted as text, as Claude Code
 * does, so a single-quoted reference names it too. The installer keeps every
 * path component it names shell-inert, so shell syntax in a path can come
 * only from the user's Factory home. Windows shell-form references become
 * cmd.exe's `%NAME%` spelling, which cmd reads from the environment without
 * expanding the path again.
 */
export function bindHooksToPlugin(
  hooks: Readonly<HookSettings>,
  pluginId: string,
  paths: Readonly<PluginPaths>
): HookSettings {
  const bindShellCommand =
    process.platform === 'win32'
      ? toCmdPluginEnvVars
      : (command: string) => expandPluginEnvVars(command, paths);
  const result: HookSettings = {};
  for (const key of DroidHookEventSchema.options) {
    const configs = hooks[key];
    if (!configs) continue;
    result[key] = configs.map((config) => ({
      ...config,
      hooks: config.hooks.map((hook) => ({
        ...hook,
        ...(!hook.args && { command: bindShellCommand(hook.command) }),
        plugin: paths,
        pluginId,
      })),
    }));
  }
  return result;
}

const MANIFEST_HOOKS_ENTRY_MESSAGE =
  'Expected a "./" path to a hooks file, an object mapping hook events to matcher groups, or an array of these';

function hookIssue(
  source: string,
  jsonPath: string,
  message: string
): HookSettingsParseResult {
  return {
    hooks: undefined,
    issues: [
      { source, jsonPath, message, outcome: HookSettingsIssueOutcome.Ignored },
    ],
  };
}

async function readTextFile(
  filePath: string
): Promise<
  { text: string } | { problem: 'was not found' | 'could not be read' }
> {
  try {
    return { text: await fs.promises.readFile(filePath, 'utf-8') };
  } catch (error) {
    const missing = getErrorCode(error) === 'ENOENT';
    if (!missing) {
      logWarn('Failed to read plugin file', {
        cause: toClassifiedError(error, 'Plugin file could not be read'),
      });
    }
    return { problem: missing ? 'was not found' : 'could not be read' };
  }
}

/** The hooks file a plugin loads without declaring it, if it has one. */
async function findDefaultHooksFile(
  pluginRoot: string
): Promise<string | undefined> {
  for (const file of [
    path.join(pluginRoot, HOOKS_DIR, HOOKS_FILE),
    path.join(pluginRoot, HOOKS_FILE),
  ]) {
    if (await fileExists(file)) return file;
  }
  return undefined;
}

async function readDefaultHooksFile(
  file: string
): Promise<HookSettingsParseResult> {
  const read = await readTextFile(file);
  if ('problem' in read) return hookIssue(file, '', `File ${read.problem}`);
  return parseHookSettingsFile(
    read.text,
    file,
    (document) => {
      const envelope = HooksEnvelopeSchema.safeParse(document);
      const [raw, pathPrefix] = envelope.success
        ? [envelope.data.hooks, ['hooks']]
        : [document, []];
      return { raw: nestFlatHookItems(raw), pathPrefix };
    },
    { fromPlugin: true }
  );
}

/**
 * The manifest's `hooks`, as Claude Code reads it: a "./" path to a hooks
 * file inside the plugin, an inline event map, or an array of either. Files
 * must wrap their event map in `hooks`; inline objects are the map itself.
 * A file already loaded, including the default one, is reported instead of
 * loaded again, so its hooks never run twice.
 */
async function readManifestHooks(
  pluginRoot: string,
  defaultHooksFile: string | undefined
): Promise<HookSettingsParseResult[]> {
  const manifestPath = path.join(pluginRoot, MANIFEST_FILE);
  const manifest = await readTextFile(manifestPath);
  if ('problem' in manifest) {
    return manifest.problem === 'was not found'
      ? []
      : [hookIssue(manifestPath, '', 'File could not be read')];
  }
  const { value, error } = parseJsoncText(manifest.text);
  if (error) {
    return [hookIssue(manifestPath, '', `Invalid JSON/JSONC at ${error}`)];
  }
  const manifestHooks = HooksEnvelopeSchema.safeParse(value);
  if (!manifestHooks.success) return [];
  const declared = manifestHooks.data.hooks;

  const list = ManifestHookEntryListSchema.safeParse(declared);
  const entries: Array<{ entry: unknown; jsonPath: Array<string | number> }> =
    list.success
      ? list.data.map((entry, index) => ({
          entry,
          jsonPath: ['hooks', index],
        }))
      : [{ entry: declared, jsonPath: ['hooks'] }];
  const loadedFiles = defaultHooksFile ? [defaultHooksFile] : [];
  // Files are claimed in declaration order before any read, so the later of
  // two entries naming one file is the one reported.
  const resolved = entries.map(({ entry, jsonPath }) => {
    const inline = HookEventMapSchema.safeParse(entry);
    if (inline.success) {
      return parseHookSettings(
        nestFlatHookItems(inline.data),
        manifestPath,
        jsonPath,
        { fromPlugin: true }
      );
    }
    const at = formatJsonPath(jsonPath);
    const filePath = z.string().safeParse(entry);
    if (!filePath.success) {
      return hookIssue(manifestPath, at, MANIFEST_HOOKS_ENTRY_MESSAGE);
    }
    const name = JSON.stringify(filePath.data);
    if (!filePath.data.startsWith('./')) {
      return hookIssue(
        manifestPath,
        at,
        `Hook file path ${name} must start with "./"`
      );
    }
    const file = path.resolve(pluginRoot, filePath.data);
    if (arePathsEqual(file, pluginRoot)) {
      return hookIssue(
        manifestPath,
        at,
        `Hook file path ${name} must name a file`
      );
    }
    if (!isPathDescendant(file, pluginRoot)) {
      return hookIssue(
        manifestPath,
        at,
        `Hook file path ${name} must stay inside the plugin directory`
      );
    }
    if (loadedFiles.some((loaded) => arePathsEqual(loaded, file))) {
      return hookIssue(
        manifestPath,
        at,
        `Hook file ${name} is already loaded; hooks/hooks.json loads by default, so list only other files, each once`
      );
    }
    loadedFiles.push(file);
    return { file, name, at };
  });

  return Promise.all(
    resolved.map(async (result) => {
      if (!('file' in result)) return result;
      const read = await readTextFile(result.file);
      if ('problem' in read) {
        return hookIssue(
          manifestPath,
          result.at,
          `Hook file ${result.name} ${read.problem}`
        );
      }
      return parseHookSettingsFile(
        read.text,
        result.file,
        (document) => {
          const envelope = HooksEnvelopeSchema.safeParse(document);
          return {
            raw: nestFlatHookItems(
              envelope.success ? envelope.data.hooks : undefined
            ),
            pathPrefix: ['hooks'],
          };
        },
        { fromPlugin: true }
      );
    })
  );
}

/**
 * Every hooks source a plugin ships, in merge order: the default hooks file
 * first, then the entries its manifest declares.
 */
export async function readPluginHooks(
  pluginRoot: string
): Promise<HookSettingsParseResult[]> {
  const defaultHooksFile = await findDefaultHooksFile(pluginRoot);
  return [
    ...(defaultHooksFile ? [await readDefaultHooksFile(defaultHooksFile)] : []),
    ...(await readManifestHooks(pluginRoot, defaultHooksFile)),
  ];
}
