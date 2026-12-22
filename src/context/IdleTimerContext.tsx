import React, { createContext, useContext, useState, useEffect, useRef, useCallback, ReactNode } from 'react';
import { PeerConnection } from '../webrtc/peer';

const STORAGE_KEY = 'fs_idle_limit_seconds';
const DEFAULT_LIMIT_SECONDS = 60;
const ALLOWED_LIMITS = [0, 30, 60, 120, 300] as const;

export type IdleLimitOption = (typeof ALLOWED_LIMITS)[number];

interface IdleTimerContextType {
  isConnected: boolean;
  role: 'sender' | 'receiver' | null;
  idleLimitSeconds: number;
  remainingSeconds: number;
  isTransferring: boolean;
  registerPeer: (peer: PeerConnection, role: 'sender' | 'receiver', onManualDisconnect?: () => void) => void;
  unregisterPeer: (peer?: PeerConnection | null) => void;
  updateTick: (remainingSeconds: number, isTransferring: boolean) => void;
  setIdleLimitSeconds: (seconds: number) => void;
  resetIdleTimer: () => void;
  disconnectNow: () => void;
}

function readStoredLimit(): number {
  if (typeof window === 'undefined') return DEFAULT_LIMIT_SECONDS;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return DEFAULT_LIMIT_SECONDS;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && ALLOWED_LIMITS.includes(parsed as IdleLimitOption)) {
      return parsed;
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_LIMIT_SECONDS;
}

export function formatIdleDuration(seconds: number): string {
  if (seconds <= 0) return 'Off';
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

const IdleTimerContext = createContext<IdleTimerContextType>({
  isConnected: false,
  role: null,
  idleLimitSeconds: DEFAULT_LIMIT_SECONDS,
  remainingSeconds: DEFAULT_LIMIT_SECONDS,
  isTransferring: false,
  registerPeer: () => {},
  unregisterPeer: () => {},
  updateTick: () => {},
  setIdleLimitSeconds: () => {},
  resetIdleTimer: () => {},
  disconnectNow: () => {},
});

export function IdleTimerProvider({ children }: { children: ReactNode }) {
  const [idleLimitSeconds, setIdleLimitState] = useState<number>(() => readStoredLimit());
  const [isConnected, setIsConnected] = useState(false);
  const [role, setRole] = useState<'sender' | 'receiver' | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(() => readStoredLimit());
  const [isTransferring, setIsTransferring] = useState(false);

  const activePeerRef = useRef<PeerConnection | null>(null);
  const disconnectHandlerRef = useRef<(() => void) | null>(null);
  const idleLimitRef = useRef<number>(idleLimitSeconds);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastActivityResetRef = useRef<number>(0);

  useEffect(() => {
    idleLimitRef.current = idleLimitSeconds;
  }, [idleLimitSeconds]);

  const setIdleLimitSeconds = useCallback((seconds: number) => {
    const normalized = ALLOWED_LIMITS.includes(seconds as IdleLimitOption) ? seconds : DEFAULT_LIMIT_SECONDS;
    setIdleLimitState(normalized);
    idleLimitRef.current = normalized;
    setRemainingSeconds(normalized);

    try {
      localStorage.setItem(STORAGE_KEY, String(normalized));
    } catch {
      // Ignore storage write errors
    }

    if (activePeerRef.current) {
      activePeerRef.current.setInactivityLimit(normalized);
    }
  }, []);

  const registerPeer = useCallback(
    (peer: PeerConnection, peerRole: 'sender' | 'receiver', onManualDisconnect?: () => void) => {
      activePeerRef.current = peer;
      disconnectHandlerRef.current = onManualDisconnect || null;
      peer.setInactivityLimit(idleLimitRef.current);
      peer.resetActivity();
      setRole(peerRole);
      setIsConnected(true);
      setIsTransferring(false);
      setRemainingSeconds(idleLimitRef.current);
    },
    []
  );

  const unregisterPeer = useCallback((peer?: PeerConnection | null) => {
    if (peer && activePeerRef.current && activePeerRef.current !== peer) {
      return;
    }
    activePeerRef.current = null;
    disconnectHandlerRef.current = null;
    setIsConnected(false);
    setRole(null);
    setIsTransferring(false);
    setRemainingSeconds(idleLimitRef.current);
  }, []);

  const updateTick = useCallback((remaining: number, transferring: boolean) => {
    setRemainingSeconds(remaining);
    setIsTransferring(transferring);
  }, []);

  const resetIdleTimer = useCallback(() => {
    if (activePeerRef.current) {
      activePeerRef.current.resetActivity();
      setRemainingSeconds(idleLimitRef.current);
    } else {
      setRemainingSeconds(idleLimitRef.current);
    }
  }, []);

  const disconnectNow = useCallback(() => {
    if (disconnectHandlerRef.current) {
      disconnectHandlerRef.current();
    } else if (activePeerRef.current) {
      activePeerRef.current.sendMessage?.({ type: 'disconnect' }).catch(() => {});
      const p = activePeerRef.current;
      window.setTimeout(() => p.close(), 150);
      unregisterPeer(p);
    }
  }, [unregisterPeer]);

  // Global user activity tracker while a peer session is active
  useEffect(() => {
    if (!isConnected) return;

    const triggerReset = () => {
      const now = Date.now();
      // Throttle UI/state resets to at most once every 300ms for smooth performance
      if (now - lastActivityResetRef.current < 300) return;
      lastActivityResetRef.current = now;
      if (activePeerRef.current) {
        activePeerRef.current.resetActivity();
      }
    };

    const handleMouseMove = (e: MouseEvent) => {
      const prev = lastPointerPosRef.current;
      if (prev) {
        const dx = Math.abs(e.clientX - prev.x);
        const dy = Math.abs(e.clientY - prev.y);
        // Ignore sub-10px micro-jitter so idle disconnect isn't blocked on desktop trackpads
        if (dx < 10 && dy < 10) return;
      }
      lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
      triggerReset();
    };

    window.addEventListener('pointerdown', triggerReset, { passive: true });
    window.addEventListener('keydown', triggerReset, { passive: true });
    window.addEventListener('touchstart', triggerReset, { passive: true });
    window.addEventListener('scroll', triggerReset, { passive: true });
    window.addEventListener('mousemove', handleMouseMove, { passive: true });

    return () => {
      window.removeEventListener('pointerdown', triggerReset);
      window.removeEventListener('keydown', triggerReset);
      window.removeEventListener('touchstart', triggerReset);
      window.removeEventListener('scroll', triggerReset);
      window.removeEventListener('mousemove', handleMouseMove);
      lastPointerPosRef.current = null;
    };
  }, [isConnected]);

  return (
    <IdleTimerContext.Provider
      value={{
        isConnected,
        role,
        idleLimitSeconds,
        remainingSeconds,
        isTransferring,
        registerPeer,
        unregisterPeer,
        updateTick,
        setIdleLimitSeconds,
        resetIdleTimer,
        disconnectNow,
      }}
    >
      {children}
    </IdleTimerContext.Provider>
  );
}

export function useIdleTimer() {
  return useContext(IdleTimerContext);
}
