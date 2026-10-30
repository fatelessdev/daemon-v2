import * as path from 'path';

import { type CustomDroid, type DroidMetadata } from '@factory/common/settings';
import {
  SettingsLevel,
  type DroidLocation,
} from '@factory/droid-sdk-core/protocol/settings';
import { logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { SettingsManager } from '@factory/runtime/settings';

import { getAvailableModelsForExec } from '@/models/availability';
import { DroidParser } from '@/services/droids/DroidParser';
import { DroidValidator } from '@/services/droids/DroidValidator';
import { DroidConfig } from '@/services/droids/types';
import { sanitizeDroidName } from '@/utils/droids/paths';

/**
 * Service for droid CRUD operations.
 * Uses SettingsManager for all persistence operations.
 */
export class DroidStorageService {
  private readonly settingsManager: SettingsManager;

  constructor(
    settingsManager: SettingsManager = SettingsManager.getInstance()
  ) {
    this.settingsManager = settingsManager;
  }

  /**
   * Get all droids from resolved settings
   */
  private async getAllDroids(): Promise<CustomDroid[]> {
    const manager = this.settingsManager;
    const settings = await manager.getResolvedSettings();
    return settings.droids?.customDroids ?? [];
  }

  /**
   * Create a new droid
   */
  async createDroid(
    name: string,
    systemPrompt: string,
    metadata: Partial<DroidMetadata>,
    location: DroidLocation
  ): Promise<CustomDroid> {
    const sanitizedName = sanitizeDroidName(name);
    const manager = this.settingsManager;
    const level =
      location === 'personal' ? SettingsLevel.User : SettingsLevel.Project;

    const targetPath =
      location === 'personal'
        ? manager.getUserPath()
        : manager.getProjectPath();

    if (!targetPath) {
      throw new MetaError('Cannot determine target path for droid', {
        location,
      });
    }

    const filePath = path.join(targetPath, 'droids', `${sanitizedName}.md`);

    const newDroid: CustomDroid = {
      metadata: {
        ...metadata,
        name: sanitizedName, // Must come after spread to prevent override
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      systemPrompt,
      location,
      filePath,
      lastModified: Date.now(),
      validationResult: { valid: true, errors: [], warnings: [] },
    };

    // Compute the new list inside the updater: persisting the droid list
    // deletes any droid file not in it, so the base must be the fresh
    // on-disk state, never this process's cached snapshot.
    await manager.updateLevelSettings(level, (current) => {
      const currentDroids = current.droids?.customDroids ?? [];
      if (currentDroids.some((d) => d.metadata.name === sanitizedName)) {
        throw new MetaError('Droid already exists', {
          name: sanitizedName,
          location,
        });
      }
      return { droids: { customDroids: [...currentDroids, newDroid] } };
    });

    logInfo('Created droid', { name: sanitizedName, path: filePath });
    return newDroid;
  }

  /**
   * Read a droid by name
   */
  async readDroid(
    name: string,
    location?: DroidLocation
  ): Promise<CustomDroid | null> {
    const sanitizedName = sanitizeDroidName(name);
    const droids = await this.getAllDroids();

    if (location) {
      return (
        droids.find(
          (d) => d.metadata.name === sanitizedName && d.location === location
        ) ?? null
      );
    }

    // Project takes precedence over personal
    return (
      droids.find(
        (d) => d.metadata.name === sanitizedName && d.location === 'project'
      ) ??
      droids.find((d) => d.metadata.name === sanitizedName) ??
      null
    );
  }

  /**
   * Update an existing droid
   */
  async updateDroid(
    name: string,
    updates: {
      systemPrompt?: string;
      metadata?: Partial<DroidMetadata>;
    },
    location: DroidLocation
  ): Promise<CustomDroid> {
    const sanitizedName = sanitizeDroidName(name);
    const manager = this.settingsManager;
    const level =
      location === 'personal' ? SettingsLevel.User : SettingsLevel.Project;

    let updatedDroid: CustomDroid | undefined;
    await manager.updateLevelSettings(level, (current) => {
      const currentDroids = current.droids?.customDroids ?? [];
      const existingIndex = currentDroids.findIndex(
        (d) => d.metadata.name === sanitizedName
      );

      if (existingIndex === -1) {
        throw new MetaError('Droid not found', {
          name: sanitizedName,
          location,
        });
      }

      const existing = currentDroids[existingIndex];
      updatedDroid = {
        ...existing,
        systemPrompt: updates.systemPrompt ?? existing.systemPrompt,
        metadata: {
          ...existing.metadata,
          ...updates.metadata,
          name: existing.metadata.name, // Preserve original name, prevent rename
          updatedAt: new Date().toISOString(),
        },
        lastModified: Date.now(),
      };

      const newDroids = [...currentDroids];
      newDroids[existingIndex] = updatedDroid;
      return { droids: { customDroids: newDroids } };
    });

    if (!updatedDroid) {
      throw new MetaError('Droid update did not run', {
        name: sanitizedName,
        location,
      });
    }

    logInfo('Updated droid', { name: sanitizedName });
    return updatedDroid;
  }

  /**
   * Delete a droid
   */
  async deleteDroid(name: string, location: DroidLocation): Promise<void> {
    const sanitizedName = sanitizeDroidName(name);
    const manager = this.settingsManager;
    const level =
      location === 'personal' ? SettingsLevel.User : SettingsLevel.Project;

    await manager.updateLevelSettings(level, (current) => {
      const currentDroids = current.droids?.customDroids ?? [];
      const droidIndex = currentDroids.findIndex(
        (d) => d.metadata.name === sanitizedName
      );

      if (droidIndex === -1) {
        throw new MetaError('Droid not found', {
          name: sanitizedName,
          location,
        });
      }

      // Remove droid from array - persistDroids will delete the file
      return {
        droids: {
          customDroids: currentDroids.filter(
            (d) => d.metadata.name !== sanitizedName
          ),
        },
      };
    });

    logInfo('Deleted droid', { name: sanitizedName });
  }

  /**
   * List all droids
   */
  async listDroids(): Promise<CustomDroid[]> {
    return this.getAllDroids();
  }

  /**
   * Alias for listDroids() - for backward compatibility with DroidLoader API
   */
  async loadAllDroids(): Promise<CustomDroid[]> {
    return this.getAllDroids();
  }

  /**
   * Fresh droid read for the /droids menu: invalidate the resolved-settings cache
   * first so a stale/partial cached resolution (e.g. from a startup watcher race)
   * cannot hide a droid. Only the menu uses this; hot-path reads keep the cache.
   */
  async loadAllDroidsFresh(): Promise<CustomDroid[]> {
    this.settingsManager.invalidateResolvedCache();
    return this.getAllDroids();
  }

  /**
   * List droids from a specific location
   */
  async listDroidsFromLocation(
    location: DroidLocation
  ): Promise<CustomDroid[]> {
    const droids = await this.getAllDroids();
    return droids.filter((d) => d.location === location);
  }

  /**
   * Check if any droids exist
   */
  async hasDroids(): Promise<boolean> {
    const droids = await this.getAllDroids();
    return droids.length > 0;
  }

  /**
   * Get available droid names for tool enum
   */
  async getAvailableDroidNames(): Promise<string[]> {
    const droids = await this.getAllDroids();
    return droids.map((d) => d.metadata.name);
  }

  /**
   * Export a droid to a string (for sharing)
   */
  async exportDroid(name: string, location?: DroidLocation): Promise<string> {
    const droid = await this.readDroid(name, location);
    if (!droid) {
      throw new MetaError('Droid not found', { name });
    }

    return DroidParser.stringify(droid.systemPrompt, droid.metadata);
  }

  /**
   * Import a droid from a string
   */
  async importDroid(
    content: string,
    location: DroidLocation,
    overwrite = false
  ): Promise<DroidConfig> {
    const availableModels = await getAvailableModelsForExec();
    const parsed = DroidParser.parse(content, availableModels);

    if (!parsed.metadata.name) {
      throw new MetaError('Invalid droid content: missing name in metadata');
    }

    const metadata = parsed.metadata;
    const sanitizedName = sanitizeDroidName(metadata.name);

    // Check if droid exists
    const existing = await this.readDroid(sanitizedName, location);

    if (!overwrite && existing) {
      throw new MetaError('Droid already exists', {
        name: sanitizedName,
        location,
      });
    }

    // Validate metadata (not full config since filePath is not known yet)
    const metadataValidation = DroidValidator.validateMetadata(
      parsed.metadata,
      availableModels
    );
    if (!metadataValidation.valid) {
      throw new MetaError('Invalid droid configuration', {
        errorMessage: JSON.stringify(metadataValidation.errors),
      });
    }

    // Validate system prompt
    const promptValidation = DroidValidator.validateSystemPrompt(
      parsed.systemPrompt.trim()
    );
    if (!promptValidation.valid) {
      throw new MetaError('Invalid droid configuration', {
        errorMessage: JSON.stringify(promptValidation.errors),
      });
    }

    // Create or update the droid
    if (existing) {
      const updated = await this.updateDroid(
        sanitizedName,
        { systemPrompt: parsed.systemPrompt.trim(), metadata },
        location
      );
      return {
        metadata: updated.metadata,
        systemPrompt: updated.systemPrompt,
        location: updated.location,
        filePath: updated.filePath,
      };
    }

    const created = await this.createDroid(
      sanitizedName,
      parsed.systemPrompt.trim(),
      metadata,
      location
    );
    return {
      metadata: created.metadata,
      systemPrompt: created.systemPrompt,
      location: created.location,
      filePath: created.filePath,
    };
  }
}
