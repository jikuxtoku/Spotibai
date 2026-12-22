import { create } from 'zustand';
import {
  DEFAULT_PROFILE_ID,
  type CreateProfileRequest,
  type DesktopPreferences,
  type Profile,
  type UpdateProfileRequest,
} from '@kaijin-re-zero/shared';
import { apiClient } from '@/lib/apiClient';
import { clearClientSearchCache } from '@/views/SearchView';
import { useConnectionStore } from './useConnectionStore';
import { useLibraryStore } from './useLibraryStore';
import { usePlayerStore } from './usePlayerStore';
import { useUiStore } from './useUiStore';

export interface ProfileEditorModalState {
  open: boolean;
  mode: 'create' | 'edit';
  profile: Profile | null;
}

interface ProfileStoreState {
  profiles: Profile[];
  activeProfileId: string;
  initialized: boolean;
  pickerOpen: boolean;
  pickerDismissible: boolean;
  switching: boolean;
  editorModal: ProfileEditorModalState;
  deleteTarget: Profile | null;

  getActiveProfile: () => Profile | null;
  initialize: (alwaysShowPicker: boolean) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  openPicker: (dismissible?: boolean) => void;
  closePicker: () => void;

  openCreateModal: () => void;
  openEditModal: (profile: Profile) => void;
  closeEditorModal: () => void;

  openDeleteModal: (profile: Profile) => void;
  closeDeleteModal: () => void;

  switchProfile: (
    targetId: string,
    options?: { closePicker?: boolean; skipFlush?: boolean },
  ) => Promise<boolean>;
  createProfile: (input: CreateProfileRequest) => Promise<Profile | null>;
  updateProfile: (id: string, patch: UpdateProfileRequest) => Promise<Profile | null>;
  deleteProfile: (id: string) => Promise<boolean>;
}

let switchSequence = 0;

export const useProfileStore = create<ProfileStoreState>((set, get) => ({
  profiles: [],
  activeProfileId: DEFAULT_PROFILE_ID,
  initialized: false,
  pickerOpen: false,
  pickerDismissible: false,
  switching: false,
  editorModal: { open: false, mode: 'create', profile: null },
  deleteTarget: null,

  getActiveProfile: () => {
    const { profiles, activeProfileId } = get();
    return profiles.find((p) => p.id === activeProfileId) ?? profiles[0] ?? null;
  },

  initialize: async (alwaysShowPicker: boolean) => {
    try {
      const res = window.reZero?.profiles?.list
        ? await window.reZero.profiles.list()
        : await apiClient.listProfiles();
      const profiles = res.profiles;
      const activeProfileId = res.activeProfileId || profiles[0]?.id || DEFAULT_PROFILE_ID;
      const isStress = Boolean(window.reZero?.isStressMode);
      const shouldOpenPicker =
        !isStress && profiles.length > 0 && (profiles.length >= 2 || alwaysShowPicker);

      set({
        profiles,
        activeProfileId,
        initialized: true,
        pickerOpen: shouldOpenPicker,
        pickerDismissible: false,
      });
    } catch {
      set({ initialized: true, pickerOpen: false });
    }
  },

  refreshProfiles: async () => {
    try {
      const res = window.reZero?.profiles?.list
        ? await window.reZero.profiles.list()
        : await apiClient.listProfiles();
      set({
        profiles: res.profiles,
        activeProfileId: res.activeProfileId || get().activeProfileId,
      });
    } catch {
      // Non-fatal
    }
  },

  openPicker: (dismissible = true) => {
    void get().refreshProfiles();
    useUiStore.getState().setActivePopover(null);
    useUiStore.getState().closeTrackContextMenu();
    set({ pickerOpen: true, pickerDismissible: dismissible });
  },

  closePicker: () => {
    if (!get().pickerDismissible) return;
    set({ pickerOpen: false });
  },

  openCreateModal: () =>
    set({ editorModal: { open: true, mode: 'create', profile: null } }),

  openEditModal: (profile) =>
    set({ editorModal: { open: true, mode: 'edit', profile } }),

  closeEditorModal: () =>
    set({ editorModal: { open: false, mode: 'create', profile: null } }),

  openDeleteModal: (profile) => set({ deleteTarget: profile }),
  closeDeleteModal: () => set({ deleteTarget: null }),

  switchProfile: async (targetId, options = {}) => {
    const seq = ++switchSequence;
    const closePicker = options.closePicker ?? true;
    const isInitialPickerPick = get().pickerOpen && !get().pickerDismissible;
    const skipFlush = options.skipFlush ?? isInitialPickerPick;

    set({ switching: true });
    try {
      // 1. Flush outgoing profile's listening time & session, stop audio & clear SMTC
      await usePlayerStore.getState().prepareForProfileSwitch({ skipPersist: skipFlush });
      if (seq !== switchSequence) return false;

      // 2. Swap active profile atomically in Main Process + Backend
      let nextProfiles = get().profiles;
      let nextActiveId = targetId;
      let nextPrefs: DesktopPreferences | null = null;

      if (window.reZero?.profiles?.switch) {
        const res = await window.reZero.profiles.switch(targetId);
        nextProfiles = res.profiles;
        nextActiveId = res.activeProfileId;
        nextPrefs = res.preferences;
      } else {
        const res = await apiClient.activateProfile(targetId);
        nextProfiles = res.profiles;
        nextActiveId = res.activeProfileId;
      }
      if (seq !== switchSequence) return false;

      // 3. Wipe all renderer caches, overlays, and reset navigation cleanly
      clearClientSearchCache();
      useLibraryStore.getState().resetForProfile(nextActiveId);
      const ui = useUiStore.getState();
      ui.setActivePopover(null);
      ui.closeTrackContextMenu();
      ui.setQueueDrawerOpen(false);
      ui.setExpandedNowPlayingOpen(false);
      ui.setCommandPaletteOpen(false);
      ui.setCustomBackgroundDataUrl(null);
      ui.setCustomBackgroundBakedUrl(null);
      ui.pushRoute({ view: 'home' });

      // 4. Hydrate incoming profile's theme, background, audio prefs, EQ, library, and saved session (paused)
      if (nextPrefs) {
        useConnectionStore.getState().hydrateActiveProfilePreferences(nextPrefs);
      }

      set({
        profiles: nextProfiles,
        activeProfileId: nextActiveId,
        ...(closePicker ? { pickerOpen: false, pickerDismissible: true } : {}),
      });

      await Promise.allSettled([
        usePlayerStore.getState().fetchEqPresets(),
        useLibraryStore.getState().fetchAll(),
      ]);
      if (seq !== switchSequence) return false;

      const effectiveStartupCtx =
        nextPrefs?.startupPlaybackContext ??
        useConnectionStore.getState().preferences.startupPlaybackContext;
      if (effectiveStartupCtx !== 'empty') {
        await usePlayerStore.getState().restoreSavedSession();
      }
      return true;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Failed to switch profile');
      return false;
    } finally {
      if (seq === switchSequence) {
        set({ switching: false });
      }
    }
  },

  createProfile: async (input) => {
    try {
      const res = window.reZero?.profiles?.create
        ? await window.reZero.profiles.create(input)
        : await apiClient.createProfile(input);
      set({
        profiles: res.profiles,
        activeProfileId: res.activeProfileId,
        editorModal: { open: false, mode: 'create', profile: null },
      });
      useUiStore.getState().pushToast('success', `Created profile "${res.profile.name}"`);
      return res.profile;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Failed to create profile');
      return null;
    }
  },

  updateProfile: async (id, patch) => {
    try {
      const res = window.reZero?.profiles?.update
        ? await window.reZero.profiles.update(id, patch)
        : await apiClient.updateProfile(id, patch);
      set({
        profiles: res.profiles,
        activeProfileId: res.activeProfileId,
        editorModal: { open: false, mode: 'create', profile: null },
      });
      useUiStore.getState().pushToast('success', `Updated profile "${res.profile.name}"`);
      return res.profile;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Failed to update profile');
      return null;
    }
  },

  deleteProfile: async (id) => {
    const isDeletingActive = get().activeProfileId === id;
    try {
      if (isDeletingActive) {
        // Stop playback & clear SMTC without saving deleted profile's session
        await usePlayerStore.getState().prepareForProfileSwitch({ skipPersist: true });
      }

      const res = window.reZero?.profiles?.delete
        ? await window.reZero.profiles.delete(id)
        : await apiClient.deleteProfile(id);

      set({
        profiles: res.profiles,
        activeProfileId: res.activeProfileId,
        deleteTarget: null,
      });

      if (isDeletingActive || res.deletedWasActive) {
        clearClientSearchCache();
        useLibraryStore.getState().resetForProfile(res.activeProfileId);
        useUiStore.getState().setCustomBackgroundDataUrl(null);
        useUiStore.getState().setCustomBackgroundBakedUrl(null);
        useUiStore.getState().setActivePopover(null);
        useUiStore.getState().closeTrackContextMenu();
        if ('preferences' in res && res.preferences) {
          useConnectionStore
            .getState()
            .hydrateActiveProfilePreferences(res.preferences as DesktopPreferences);
        }
        // Route straight to Profile Picker when deleting the active profile
        set({ pickerOpen: true, pickerDismissible: false });
      }

      useUiStore.getState().pushToast('success', 'Profile deleted');
      return true;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Failed to delete profile');
      return false;
    }
  },
}));
