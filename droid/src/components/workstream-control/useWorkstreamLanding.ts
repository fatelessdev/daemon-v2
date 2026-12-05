import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Opens Workstream Control on a workstream session picked in the fullscreen
 * display, once that session is on screen and its roster names its
 * workstream, so Workstream Control opens on its tab. The returned function
 * records a pick whose switch succeeded, so a failed or cancelled one never
 * arms it; a session that belongs to no workstream is forgotten once another
 * session takes the screen.
 */
export function useWorkstreamLanding({
  fullscreen,
  sessionId,
  rosterReady,
  open,
}: {
  fullscreen: boolean;
  /** The session on screen. */
  sessionId: string | null;
  /** The roster of the session on screen names its workstream. */
  rosterReady: boolean;
  open: () => void;
}): (picked: string) => void {
  const [landing, setLanding] = useState<{
    sessionId: string;
    from: string | null;
  }>();
  const openRef = useRef(open);
  openRef.current = open;
  // Read at the pick, so the returned function keeps one identity.
  const screenRef = useRef({ fullscreen, sessionId });
  screenRef.current = { fullscreen, sessionId };
  useEffect(() => {
    if (!landing) return;
    // A pick the display switched away from, as one still connecting, would
    // otherwise open it in scrollback once it lands.
    if (!fullscreen) {
      setLanding(undefined);
      return;
    }
    if (sessionId !== landing.sessionId) {
      if (sessionId !== landing.from) setLanding(undefined);
      return;
    }
    if (!rosterReady) return;
    setLanding(undefined);
    openRef.current();
  }, [landing, fullscreen, sessionId, rosterReady]);
  return useCallback((picked: string) => {
    const screen = screenRef.current;
    if (screen.fullscreen) {
      setLanding({ sessionId: picked, from: screen.sessionId });
    }
  }, []);
}
