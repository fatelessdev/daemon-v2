import * as os from 'os';
import * as path from 'path';

export function getSoftwareFactoryHomeDir(factoryHomeDir?: string): string {
  const base = factoryHomeDir ?? path.join(os.homedir(), '.factory');
  return path.join(base, 'software-factory');
}
