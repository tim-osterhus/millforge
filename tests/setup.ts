/** Vitest has no `import.meta.resolve`, so in-process commands use admission from the built package. Run the build first. */
import {vi} from 'vitest';
import {MillforgeError} from '../src/contracts.js';
import type * as Admission from '../src/runtime-admission.js';
import * as built from '../dist/node/src/runtime-admission.js';

vi.mock('../src/runtime-admission.js', async original => ({
  ...await original<typeof Admission>(),
  admitRuntime: async (...args: Parameters<typeof Admission.admitRuntime>) => {
    try { return await built.admitRuntime(...args); }
    catch (error) {
      const {code, message} = error as MillforgeError;
      throw new MillforgeError(code, message);
    }
  },
}));
