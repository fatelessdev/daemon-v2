import { z } from 'zod';

export const TestRootOverrideSchema = z.record(z.array(z.string()));
