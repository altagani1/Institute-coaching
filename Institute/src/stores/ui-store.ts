import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/**
 * The single zustand store (06 §6.3). Holds cross-cutting chrome state only:
 * sidebar collapsed, command-palette open, density preference, dismissed
 * banner ids, and the transient "SW update ready" flag (05 §6.1 — chrome
 * state driving the update toast, NOT sync status). Domain data
 * (Dexie/React Query), form state (RHF), session and sync status are
 * explicitly NOT allowed here; adding a second store requires an ADR note
 * in 06-frontend-ui.md.
 */
export type Density = "comfortable" | "compact";

type UiState = {
  sidebarOpen: boolean;
  commandPaletteOpen: boolean;
  density: Density;
  dismissedBannerIds: string[];
  /** A new service worker is installed and waiting (05 §6.1). Transient. */
  swUpdateReady: boolean;
  setSidebarOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  toggleCommandPalette: () => void;
  setDensity: (density: Density) => void;
  dismissBanner: (id: string) => void;
  setSwUpdateReady: (ready: boolean) => void;
};

export const useUiStore = create<UiState>()(
  persist(
    (set) => ({
      sidebarOpen: true,
      commandPaletteOpen: false,
      density: "comfortable",
      dismissedBannerIds: [],
      swUpdateReady: false,
      setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
      setCommandPaletteOpen: (commandPaletteOpen) =>
        set({ commandPaletteOpen }),
      toggleCommandPalette: () =>
        set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen })),
      setDensity: (density) => set({ density }),
      dismissBanner: (id) =>
        set((state) =>
          state.dismissedBannerIds.includes(id)
            ? state
            : { dismissedBannerIds: [...state.dismissedBannerIds, id] },
        ),
      setSwUpdateReady: (swUpdateReady) => set({ swUpdateReady }),
    }),
    {
      name: "institute-erp:ui",
      storage: createJSONStorage(() => localStorage),
      // Transient flags (palette open) are not persisted.
      partialize: ({ sidebarOpen, density, dismissedBannerIds }) => ({
        sidebarOpen,
        density,
        dismissedBannerIds,
      }),
      // Rehydrate after mount (in <Providers>) so the static Class-B shell
      // hydrates deterministically — localStorage differs per device.
      skipHydration: true,
    },
  ),
);
