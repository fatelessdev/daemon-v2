import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Opens Workstream Control on a workstream session picked in the fullscreen
 * display, once that session is on screen and its roster names its
 * workstream, so Workstream Control opens on its tab, or on the tab the
 * landing names. The returned function records a pick whose switch
 * succeeded, so a failed or cancelled one never arms it; a session that
 * belongs to no workstream is forgotten once another session takes the
 * screen, and any pick once the Droids view opens. Without room for
 * Workstream Control's panes the pick stays in the chat, whose question form
 * a resize notice would hide.
 */
export function useWorkstreamLanding({
  fullscreen,
  sessionId,
  rosterReady,
  fits,
  droidsViewShown,
  open,
}: {
  fullscreen: boolean;
  /** The session on screen. */
  sessionId: string | null;
  /** The roster of the session on screen names its workstream. */
  rosterReady: boolean;
  /** Workstream Control has room for its panes. */
  fits: boolean;
  droidsViewShown: boolean;
  /** Opens Workstream Control, on `tabSessionId`'s tab when set. */
  open: (tabSessionId: string | undefined) => void;
}): (picked: string, tabSessionId?: string) => void {
  const [landing, setLanding] = useState<{
    sessionId: string;
    from: string | null;
    tabSessionId: string | undefined;
  }>();
  const openRef = useRef(open);
  openRef.current = open;
  // Read at the pick, so the returned function keeps one identity.
  const screenRef = useRef({ fullscreen, sessionId });
  screenRef.current = { fullscreen, sessionId };
  useEffect(() => {
    if (!landing) return;
    // A pick the display switched away from, as one still connecting, would
    // otherwise open it in scrollback once it lands; a Droids view opened
    // while the roster loads would lose the screen to it.
    if (!fullscreen || droidsViewShown) {
      setLanding(undefined);
      return;
    }
    if (sessionId !== landing.sessionId) {
      if (sessionId !== landing.from) setLanding(undefined);
      return;
    }
    if (!rosterReady) return;
    setLanding(undefined);
    if (fits) openRef.current(landing.tabSessionId);
  }, [landing, fullscreen, droidsViewShown, sessionId, rosterReady, fits]);
  return useCallback((picked: string, tabSessionId?: string) => {
    const screen = screenRef.current;
    if (screen.fullscreen) {
      setLanding({ sessionId: picked, from: screen.sessionId, tabSessionId });
    }
  }, []);
}
