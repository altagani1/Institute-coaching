// @vitest-environment jsdom
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InboxPageDto } from "@/features/notifications/schemas";

/**
 * Bell poll hook (09 §4.1): 60 s interval while the tab is VISIBLE, paused
 * when hidden, plus the poll-delta toast. Fake timers drive the interval;
 * fetch is stubbed at the global; the sync-engine and Server Action imports
 * are mocked so the test exercises polling policy, nothing else.
 */

const toastFn = vi.hoisted(() =>
  Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
);
vi.mock("sonner", () => ({ toast: toastFn }));
vi.mock("@/offline/use-sync", () => ({ useSyncContext: () => null }));
vi.mock("@/features/notifications/actions", () => ({
  markNotificationsReadAction: vi.fn(),
  markAllNotificationsReadAction: vi.fn(),
}));

import {
  BELL_POLL_INTERVAL_MS,
  useBellPoll,
  useUnreadTitleSuffix,
} from "@/features/notifications/hooks";

function pageResponse(unreadCount: number, titles: string[] = []): Response {
  const body: InboxPageDto = {
    unreadCount,
    items: titles.map((title, index) => ({
      id: `id-${index}`,
      templateKey: "fees.dues_generated_digest",
      title,
      body: `${title} body`,
      data: null,
      readAt: null,
      createdAt: new Date().toISOString(),
    })),
    nextCursor: null,
  };
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ data: body }),
  } as unknown as Response;
}

const fetchMock = vi.fn<typeof fetch>();

let visibility: DocumentVisibilityState = "visible";

function setVisibility(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  toastFn.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("useBellPoll", () => {
  it("fetches immediately, then every 60 s while the tab is visible", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(pageResponse(0)));
    const { unmount } = renderHook(() => useBellPoll(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/notifications?limit=8");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BELL_POLL_INTERVAL_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BELL_POLL_INTERVAL_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    unmount();
  });

  it("pauses the interval while the tab is hidden and resumes on visible", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(pageResponse(0)));
    const { unmount } = renderHook(() => useBellPoll(), {
      wrapper: createWrapper(),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => setVisibility("hidden"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BELL_POLL_INTERVAL_MS * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1); // no polls in the background

    act(() => setVisibility("visible"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BELL_POLL_INTERVAL_MS);
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    unmount();
  });

  it("does not poll at all when disabled", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(pageResponse(0)));
    const { unmount } = renderHook(() => useBellPoll({ enabled: false }), {
      wrapper: createWrapper(),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BELL_POLL_INTERVAL_MS * 2);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    unmount();
  });

  it("toasts once (quietly) when the unread count rises between polls — never on first load", async () => {
    fetchMock
      .mockResolvedValueOnce(pageResponse(2, ["Backlog"]))
      .mockResolvedValueOnce(pageResponse(3, ["Fee reminder sent"]))
      .mockResolvedValue(pageResponse(3, ["Fee reminder sent"]));

    const { result, unmount } = renderHook(
      () => useBellPoll({ notifyOnNew: true }),
      { wrapper: createWrapper() },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.data?.unreadCount).toBe(2);
    expect(toastFn).not.toHaveBeenCalled(); // backlog is not "news"

    await act(async () => {
      // The interval fires at 60 s; the extra second lets React Query's
      // batched result application (its own zero-ish timers) land too.
      await vi.advanceTimersByTimeAsync(BELL_POLL_INTERVAL_MS + 1_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.data?.unreadCount).toBe(3);
    expect(toastFn).toHaveBeenCalledTimes(1);
    expect(toastFn.mock.calls[0]?.[0]).toBe("Fee reminder sent");

    // A stable count on the next poll must not re-toast.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BELL_POLL_INTERVAL_MS + 1_000);
    });
    expect(toastFn).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe("useUnreadTitleSuffix", () => {
  it("appends and clears the ' (n)' suffix without stacking", () => {
    document.title = "Dashboard · Institute ERP";
    const { rerender, unmount } = renderHook(
      ({ count }: { count: number | undefined }) => useUnreadTitleSuffix(count),
      { initialProps: { count: undefined as number | undefined } },
    );
    expect(document.title).toBe("Dashboard · Institute ERP");

    rerender({ count: 3 });
    expect(document.title).toBe("Dashboard · Institute ERP (3)");

    rerender({ count: 5 });
    expect(document.title).toBe("Dashboard · Institute ERP (5)");

    rerender({ count: 0 });
    expect(document.title).toBe("Dashboard · Institute ERP");

    rerender({ count: 120 });
    expect(document.title).toBe("Dashboard · Institute ERP (99+)");
    unmount();
  });
});
