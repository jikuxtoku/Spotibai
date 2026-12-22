import type { FastifyInstance } from 'fastify';
import {
  CreateProfileRequestSchema,
  ProfilePreferencesSchema,
  UpdateProfileRequestSchema,
  createDefaultProfilePreferences,
} from '@kaijin-re-zero/shared';
import type { ProfileRepository } from '../../db/repositories/profileRepo.js';
import { notFound } from '../../utils/errors.js';
import { parseOrThrow } from '../auth.js';

export function registerProfileRoutes(
  app: FastifyInstance,
  deps: {
    profileRepo: ProfileRepository;
    getActiveProfileId: () => string;
    setActiveProfile: (profileId: string) => { profile: ReturnType<ProfileRepository['getById']>; activeProfileId: string };
  },
): void {
  app.get('/api/profiles', async () => {
    return {
      profiles: deps.profileRepo.list(),
      activeProfileId: deps.getActiveProfileId(),
    };
  });

  app.post('/api/profiles', async (req) => {
    const body = parseOrThrow(CreateProfileRequestSchema, req.body ?? {});
    const created = deps.profileRepo.create({
      name: body.name,
      avatarColor: body.avatarColor,
      avatarPath: null,
    });
    return {
      profile: created,
      profiles: deps.profileRepo.list(),
      activeProfileId: deps.getActiveProfileId(),
    };
  });

  app.patch<{ Params: { id: string } }>('/api/profiles/:id', async (req) => {
    const body = parseOrThrow(UpdateProfileRequestSchema, req.body ?? {});
    const updated = deps.profileRepo.update(req.params.id, {
      name: body.name,
      avatarColor: body.avatarColor,
      ...(body.removeAvatar ? { avatarPath: null } : {}),
    });
    if (!updated) {
      throw notFound(`Profile "${req.params.id}" not found`, 'PROFILE_NOT_FOUND');
    }
    return {
      profile: updated,
      profiles: deps.profileRepo.list(),
      activeProfileId: deps.getActiveProfileId(),
    };
  });

  app.delete<{ Params: { id: string } }>('/api/profiles/:id', async (req) => {
    const res = deps.profileRepo.delete(req.params.id);
    if (res.deletedWasActive && res.nextActiveProfileId) {
      deps.setActiveProfile(res.nextActiveProfileId);
    }
    return {
      deleted: res.deleted,
      deletedWasActive: res.deletedWasActive,
      activeProfileId: deps.getActiveProfileId(),
      profiles: deps.profileRepo.list(),
    };
  });

  app.post<{ Params: { id: string } }>('/api/profiles/:id/activate', async (req) => {
    const { profile, activeProfileId } = deps.setActiveProfile(req.params.id);
    return {
      profile,
      activeProfileId,
      profiles: deps.profileRepo.list(),
      preferences:
        deps.profileRepo.getPreferences(activeProfileId) ?? createDefaultProfilePreferences(),
    };
  });

  app.get<{ Params: { id: string } }>('/api/profiles/:id/preferences', async (req) => {
    const existing = deps.profileRepo.getById(req.params.id);
    if (!existing) {
      throw notFound(`Profile "${req.params.id}" not found`, 'PROFILE_NOT_FOUND');
    }
    return deps.profileRepo.getPreferences(req.params.id) ?? createDefaultProfilePreferences();
  });

  app.put<{ Params: { id: string } }>('/api/profiles/:id/preferences', async (req) => {
    const existing = deps.profileRepo.getById(req.params.id);
    if (!existing) {
      throw notFound(`Profile "${req.params.id}" not found`, 'PROFILE_NOT_FOUND');
    }
    const body = parseOrThrow(ProfilePreferencesSchema, req.body ?? {});
    return deps.profileRepo.savePreferences(req.params.id, body);
  });
}
