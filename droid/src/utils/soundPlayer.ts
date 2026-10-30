import { execFile, spawnSync } from 'child_process';
import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { promisify } from 'util';

import {
  BuiltInSound,
  CUSTOM_SOUND_MAX_BYTES,
  DEFAULT_SOUND_VOLUME,
  SubagentSoundMode,
  SoundFocusMode,
} from '@factory/common/settings';
import { logError, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isBunVirtualFilesystemPath } from '@factory/runtime/cli';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { getFactoryDirName } from '@factory/utils/environment';

import { getTerminalFocusState } from '@/contexts/terminalFocusState';
import { getI18n } from '@/i18n';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getSettingsService } from '@/services/SettingsService';
import fxAck01Sound from '@/sounds/fx-ack01.wav' with { type: 'file' };
import fxOk01Sound from '@/sounds/fx-ok01.wav' with { type: 'file' };
import { emitTerminalBell } from '@/utils/terminalBell';
import type { SoundOption } from '@/utils/types';

const execFileAsync = promisify(execFile);

interface PlaySoundOptions {
  fallbackToBell?: boolean;
  timeout?: number;
  volume?: number;
}

/**
 * Gets the embedded sound file path
 * Bun's --compile automatically embeds files imported with {type: 'file'}
 */
function getBuiltInSoundPath(sound: BuiltInSound): string {
  switch (sound) {
    case BuiltInSound.FX_OK01:
      return fxOk01Sound;
    case BuiltInSound.FX_ACK01:
      return fxAck01Sound;
    default:
      throw new MetaError('Unknown built-in sound');
  }
}

/**
 * Checks if a command exists in the system PATH
 */
function commandExists(command: string): boolean {
  try {
    const result = spawnSync('which', [command], {
      stdio: 'ignore',
      timeout: 1000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Detects the platform and returns the appropriate command to play audio
 */
function getAudioCommand(
  filePath: string,
  volume: number
): { command: string; args: string[] } | null {
  const platform = process.platform;

  switch (platform) {
    case 'darwin': // macOS
      return {
        command: 'afplay',
        args:
          volume === 100 ? [filePath] : ['-v', String(volume / 100), filePath],
      };
    case 'linux':
      // Try common Linux audio players in order of preference
      if (commandExists('paplay')) {
        return {
          command: 'paplay',
          args:
            volume === 100
              ? [filePath]
              : [`--volume=${Math.round((65536 * volume) / 100)}`, filePath],
        };
      }
      if (commandExists('aplay')) {
        return { command: 'aplay', args: ['-q', filePath] };
      }
      if (commandExists('ffplay')) {
        return {
          command: 'ffplay',
          args: [
            '-nodisp',
            '-autoexit',
            ...(volume === 100 ? [] : ['-volume', String(volume)]),
            filePath,
          ],
        };
      }
      return null;
    case 'win32': {
      // Windows - escape single quotes in path for PowerShell
      const escapedPath = filePath.replace(/'/g, "''");
      return {
        command: 'powershell',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-c',
          `Add-Type -AssemblyName System.Windows.Forms; (New-Object Media.SoundPlayer '${escapedPath}').PlaySync()`,
        ],
      };
    }
    default:
      return null;
  }
}

/** Attenuate PCM WAV samples for players without per-playback volume controls. */
export function scaleWavVolume(source: Buffer, volume: number): Buffer {
  if (
    source.length < 12 ||
    source.toString('ascii', 0, 4) !== 'RIFF' ||
    source.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new MetaError('Volume adjustment requires a PCM WAV file');
  }
  const output = Buffer.from(source);
  let bytesPerSample: number | undefined;
  let hasData = false;
  for (let offset = 12; offset + 8 <= output.length;) {
    const id = output.toString('ascii', offset, offset + 4);
    const size = output.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > output.length) {
      throw new MetaError('Invalid WAV chunk size');
    }
    if (id === 'fmt ') {
      if (size < 16 || output.readUInt16LE(start) !== 1) {
        throw new MetaError('Volume adjustment requires a PCM WAV file');
      }
      bytesPerSample = output.readUInt16LE(start + 14) / 8;
      if (![1, 2, 3, 4].includes(bytesPerSample)) {
        throw new MetaError('Unsupported WAV sample size');
      }
    } else if (id === 'data') {
      if (!bytesPerSample || size % bytesPerSample !== 0) {
        throw new MetaError('Invalid WAV sample data');
      }
      hasData = true;
      for (
        let sampleOffset = start;
        sampleOffset < end;
        sampleOffset += bytesPerSample
      ) {
        // 8-bit PCM is unsigned with silence at 128; other widths are signed.
        if (bytesPerSample === 1) {
          output[sampleOffset] =
            128 + Math.round(((output[sampleOffset] - 128) * volume) / 100);
        } else {
          output.writeIntLE(
            Math.round(
              (output.readIntLE(sampleOffset, bytesPerSample) * volume) / 100
            ),
            sampleOffset,
            bytesPerSample
          );
        }
      }
    }
    offset = end + (size % 2);
  }
  if (!hasData) throw new MetaError('WAV file has no sample data');
  return output;
}

/**
 * Validates if a file exists and is accessible
 */
function validateSoundFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch (error) {
    logWarn('Failed to validate sound file', {
      path: filePath,
      cause: error,
    });
    return false;
  }
}

/**
 * Extracts an embedded sound file to ~/.factory/cache/sounds/
 * Returns the path to the extracted file on the real filesystem
 * Assumes the input is a bunfs path that needs extraction
 * Race-safe: handles concurrent extraction attempts gracefully
 */
function extractSoundToFactoryDir(
  embeddedPath: string,
  soundName: BuiltInSound
): string {
  try {
    const soundsDir = getFactoryHomeOperationalPath('cache', 'sounds');
    const targetPath = path.join(soundsDir, `${soundName}.wav`);

    // Log environment info to help diagnose prod vs dev differences
    logInfo('Sound extraction path resolution', {
      sourcePath: embeddedPath,
      targetPath,
    });

    // If already extracted, return the existing path
    if (fs.existsSync(targetPath)) {
      logInfo('Sound file already extracted, reusing', {
        name: soundName,
        path: targetPath,
      });
      return targetPath;
    }

    // Create sounds directory if needed (recursive handles race)
    try {
      fs.mkdirSync(soundsDir, { recursive: true });
    } catch (err) {
      // Ignore EEXIST - another process created it
      const error = err as NodeJS.ErrnoException;
      if (error.code !== 'EEXIST') throw err;
    }

    // Use exclusive flag to prevent race conditions
    try {
      const content = fs.readFileSync(embeddedPath);
      fs.writeFileSync(targetPath, content, { flag: 'wx' });
    } catch (err) {
      // If file was created by another process, use it
      const error = err as NodeJS.ErrnoException;
      if (error.code === 'EEXIST' && fs.existsSync(targetPath)) {
        return targetPath;
      }
      throw err;
    }

    logInfo('Extracted embedded sound file', {
      sourcePath: embeddedPath,
      targetPath,
      cwd: getFactoryDirName(),
    });

    return targetPath;
  } catch (error) {
    logError('Failed to extract embedded sound file', {
      cause: error,
    });
    // Return original path and let it fail downstream
    return embeddedPath;
  }
}

/**
 * Plays a sound file using system commands
 */
async function playSoundFile(
  filePath: string,
  soundName: BuiltInSound | null,
  options: PlaySoundOptions = {}
): Promise<boolean> {
  // The timeout is a zombie-player kill switch, not a latency bound: macOS
  // afplay cold starts (CoreAudio device open after idle) can take over a
  // second before playback begins, and a 2s budget SIGTERMed the player
  // mid-startup so the first sound was never heard. 5s matches the floor
  // Windows already needs for PowerShell startup overhead.
  const { volume = DEFAULT_SOUND_VOLUME, timeout = 5000 } = options;
  // A terminal bell cannot be attenuated. Never substitute it for a quieter cue.
  const fallbackToBell = (options.fallbackToBell ?? true) && volume === 100;
  const effectiveTimeout =
    process.platform === 'win32' ? Math.max(timeout, 5000) : timeout;

  // Extract embedded bunfs files to real filesystem if needed
  const actualPath =
    soundName && isBunVirtualFilesystemPath(filePath)
      ? extractSoundToFactoryDir(filePath, soundName)
      : filePath;

  if (!validateSoundFile(actualPath)) {
    logWarn('Sound file validation failed, falling back to terminal bell', {
      path: actualPath,
      name: soundName || 'custom',
    });
    if (fallbackToBell) {
      emitTerminalBell();
    }
    return false;
  }

  let audioCommand = getAudioCommand(actualPath, volume);
  if (!audioCommand) {
    logWarn('No audio player available, falling back to terminal bell', {
      platform: process.platform,
      name: soundName || 'custom',
    });
    if (fallbackToBell) {
      emitTerminalBell();
    }
    return false;
  }

  let temporaryDirectory: string | undefined;
  try {
    if (
      volume < 100 &&
      (audioCommand.command === 'aplay' ||
        audioCommand.command === 'powershell')
    ) {
      if (fs.statSync(actualPath).size > CUSTOM_SOUND_MAX_BYTES) {
        throw new MetaError('Sound file is too large for volume adjustment');
      }
      const audio = scaleWavVolume(fs.readFileSync(actualPath), volume);
      temporaryDirectory = fs.mkdtempSync(path.join(tmpdir(), 'droid-sound-'));
      const quietPath = path.join(temporaryDirectory, 'sound.wav');
      fs.writeFileSync(quietPath, audio, { mode: 0o600 });
      audioCommand = getAudioCommand(quietPath, 100);
      if (!audioCommand) return false;
    }
    await execFileAsync(audioCommand.command, audioCommand.args, {
      timeout: effectiveTimeout,
      // Use signal for clean timeout handling
      killSignal: 'SIGTERM',
    });
    return true;
  } catch (error) {
    const execError = error as Error & {
      code?: number | string;
      stderr?: string;
      killed?: boolean;
      signal?: string;
    };
    logError('Failed to play sound file', {
      path: actualPath,
      command: audioCommand?.command,
      cause: execError,
      stderr: execError.stderr,
      signal: execError.signal,
    });
    if (fallbackToBell) {
      logWarn('Falling back to terminal bell after playback failure');
      emitTerminalBell();
    }
    return false;
  } finally {
    if (temporaryDirectory) {
      try {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
      } catch (cause) {
        logWarn('Failed to remove temporary notification sound', { cause });
      }
    }
  }
}

/**
 * Plays a completion sound based on the configured sound option
 *
 * @param soundOption - Can be:
 *   - BuiltInSound enum (SUCCESS or WAITING)
 *   - 'bell' for terminal bell
 *   - 'off' to disable sound
 *   - Absolute path to a custom sound file
 * @param options - Optional configuration
 * @param focusMode - When to play sounds based on focus state (optional)
 */
export async function playCompletionSound(
  soundOption: SoundOption,
  options: PlaySoundOptions = {},
  focusMode: SoundFocusMode = SoundFocusMode.Always
): Promise<void> {
  // Handle special cases
  const volume = options.volume ?? getSettingsService().getSoundVolume();
  if (soundOption === 'off' || volume === 0) {
    return;
  }

  // In subagent mode, respect the subagent sound setting
  if (getExecRuntimeConfig().getDepth() > 0) {
    const soundMode = getSettingsService().getSubagentSoundMode();
    if (soundMode === SubagentSoundMode.Off) {
      return;
    }
    if (soundMode === SubagentSoundMode.Quiet) {
      emitTerminalBell();
      return;
    }
  }

  // Check focus mode requirements (get real-time focus state at play time)
  if (focusMode !== SoundFocusMode.Always) {
    const isTerminalFocused = getTerminalFocusState();
    if (focusMode === SoundFocusMode.Focused && !isTerminalFocused) {
      return; // Don't play when unfocused if mode is FOCUSED
    }
    if (focusMode === SoundFocusMode.Unfocused && isTerminalFocused) {
      return; // Don't play when focused if mode is UNFOCUSED
    }
  }

  if (soundOption === 'bell') {
    emitTerminalBell();
    return;
  }

  // Check if it's a built-in sound
  if (Object.values(BuiltInSound).includes(soundOption as BuiltInSound)) {
    const builtInSound = soundOption as BuiltInSound;
    const soundPath = getBuiltInSoundPath(builtInSound);
    await playSoundFile(soundPath, builtInSound, { ...options, volume });
    return;
  }

  // Treat as custom sound file path
  await playSoundFile(soundOption, null, { ...options, volume });
}

/**
 * Gets a human-readable display name for a sound option
 */
export function getSoundDisplayName(soundOption: SoundOption): string {
  const t = getI18n().t;
  if (soundOption === 'off') {
    return t('common:soundSelector.displayNameOff');
  }
  if (soundOption === 'bell') {
    return t('common:soundSelector.displayNameTerminalBell');
  }
  if (soundOption === BuiltInSound.FX_OK01) {
    return t('common:soundSelector.displayNameFxOk01');
  }
  if (soundOption === BuiltInSound.FX_ACK01) {
    return t('common:soundSelector.displayNameFxAck01');
  }
  // Custom sound file path
  return t('common:soundSelector.displayNameCustom');
}

/**
 * Gets a human-readable display name for a sound focus mode
 */
export function getSoundFocusModeDisplayName(mode: SoundFocusMode): string {
  const t = getI18n().t;
  switch (mode) {
    case SoundFocusMode.Always:
      return t('common:soundFocusMode.displayNameAlways');
    case SoundFocusMode.Focused:
      return t('common:soundFocusMode.displayNameFocused');
    case SoundFocusMode.Unfocused:
      return t('common:soundFocusMode.displayNameUnfocused');
    default:
      return t('common:soundFocusMode.displayNameAlways');
  }
}
