/** Explicit portable clones. The source is never changed and Pi is never loaded. */
import * as path from 'node:path';
import {type Json, type Obj, type Profile, type ProfileV7, type ProfileV8, canonical, id, refuse, validateProfile} from './contracts.js';
import {exactVersion, ordinaryProfile, requiredCapabilities} from './contracts-v8.js';
import {type LoadedProfile, authored, copyLoaded, diffProfiles, loadProfile, safeActiveTree} from './profile.js';
import {readCatalogBinding} from './runtime-admission.js';

export interface PortableClone {loaded: LoadedProfile; diff: Json}

async function snapshot(model: ProfileV7['model']): Promise<ProfileV7['model']> {
  if (model.metadata.source !== 'pinned-catalog') return model;
  const bound = await readCatalogBinding(model.provider, model.api, model.id);
  return {...model, metadata: {...model.metadata, snapshot: bound}};
}

async function publish(source: LoadedProfile, dest: string, profile: ProfileV7 | ProfileV8): Promise<PortableClone> {
  validateProfile(profile);
  await safeActiveTree(source.dir);
  await copyLoaded(source, path.resolve(dest), authored(profile));
  return {loaded: await loadProfile(dest), diff: await diffProfiles(source.dir, dest)};
}

/** Clone an ordinary v2 profile as v7. Everything except its runtime block and catalog snapshot carries over. */
export async function convertProfile(source: string, dest: string, newId: string, piVersion?: string): Promise<PortableClone> {
  const loaded = await loadProfile(source), original = loaded.profile;
  id(newId);
  if (original.schema !== 'millforge-profile/v2') {
    refuse('Only ordinary v2 profiles can be converted. Keep this profile on its original installation.', 'UNSUPPORTED_VERSION');
  }
  const converted: ProfileV7 = {...original, schema: 'millforge-profile/v7', profile_id: newId, revision: 1,
    runtime: {binding_version: 3, requires: requiredCapabilities(original), ...(piVersion === undefined ? {} : {pi_version: exactVersion(piVersion)})},
    model: await snapshot(original.model)};
  const restored: Profile = {...original, profile_id: newId, revision: 1};
  if (canonical(ordinaryProfile(converted) as unknown as Obj) !== canonical(restored as unknown as Obj)) refuse('profile conversion would lose data');
  return publish(loaded, dest, converted);
}

/** Clone a portable profile with the catalog entry of this installation. */
export async function recatalogProfile(source: string, dest: string, newId: string): Promise<PortableClone> {
  const loaded = await loadProfile(source), original = loaded.profile;
  id(newId);
  if (original.schema !== 'millforge-profile/v7' && original.schema !== 'millforge-profile/v8' || original.model.metadata.source !== 'pinned-catalog') {
    refuse('Only a portable profile with a pinned catalog has a snapshot to replace.', 'UNSUPPORTED_CAPABILITY');
  }
  return publish(loaded, dest, {...original, profile_id: newId, revision: 1, model: await snapshot(original.model)});
}
