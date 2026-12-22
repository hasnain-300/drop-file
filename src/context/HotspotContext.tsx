import React, { createContext, useContext, useState, useEffect, useCallback, ReactNode } from 'react';
import toast from 'react-hot-toast';

export function getDeviceId(): string {
  if (typeof window === 'undefined') return 'server_dev_id';
  try {
    let id = localStorage.getItem('fs_device_id');
    if (!id) {
      id = 'dev_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now().toString(36);
      localStorage.setItem('fs_device_id', id);
    }
    return id;
  } catch {
    return 'temp_dev_' + Math.random().toString(36).substring(2, 8);
  }
}

interface HotspotContextType {
  isHotspotActive: boolean;
  hotspotRoomId: string;
  hotspotKey: string;
  hotspotRole: 'sender' | 'receiver' | null;
  hotspotSsid: string;
  directUrl: string;
  isPeerConnected: boolean;
  detectedSignal: { roomId: string; ssid: string; senderDeviceId?: string } | null;
  startHotspot: (roomId: string, secretKey: string) => void;
  stopHotspot: () => void;
  setPeerConnectedStatus: (connected: boolean) => void;
  registerReceiverHotspot: (roomId: string, secretKey?: string) => void;
  isSameDeviceSignal: (roomId?: string) => boolean;
  myDeviceId: string;
}

const HotspotContext = createContext<HotspotContextType>({
  isHotspotActive: false,
  hotspotRoomId: '',
  hotspotKey: '',
  hotspotRole: null,
  hotspotSsid: '',
  directUrl: '',
  isPeerConnected: false,
  detectedSignal: null,
  startHotspot: () => {},
  stopHotspot: () => {},
  setPeerConnectedStatus: () => {},
  registerReceiverHotspot: () => {},
  isSameDeviceSignal: () => false,
  myDeviceId: '',
});

export function HotspotProvider({ children }: { children: ReactNode }) {
  const [isHotspotActive, setIsHotspotActive] = useState(false);
  const [hotspotRoomId, setHotspotRoomId] = useState('');
  const [hotspotKey, setHotspotKey] = useState('');
  const [hotspotRole, setHotspotRole] = useState<'sender' | 'receiver' | null>(null);
  const [hotspotSsid, setHotspotSsid] = useState('');
  const [directUrl, setDirectUrl] = useState('');
  const [isPeerConnected, setIsPeerConnected] = useState(false);
  const [detectedSignal, setDetectedSignal] = useState<{ roomId: string; ssid: string; senderDeviceId?: string } | null>(null);

  // Restore hotspot session from sessionStorage and localStorage on load
  useEffect(() => {
    try {
      const stored = sessionStorage.getItem('fs_hotspot_session');
      const backupKey = localStorage.getItem('fs_hotspot_key') || '';
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed.active && parsed.roomId) {
          setIsHotspotActive(true);
          setHotspotRoomId(parsed.roomId);
          setHotspotKey(parsed.key || backupKey);
          setHotspotRole(parsed.role || 'sender');
          setHotspotSsid(parsed.ssid || `FastShare-Direct-${parsed.roomId}`);
          setDirectUrl(parsed.url || '');
        }
      } else if (backupKey) {
        setHotspotKey(backupKey);
      }
    } catch (e) {
      // Ignore parse errors
    }
  }, []);

  // Poll for active network hotspot signals gently (prevents HTTP 429 / rate limit errors)
  useEffect(() => {
    let isMounted = true;
    let isFetching = false;
    let timeoutId: number | undefined;
    let backoffMs = 15000;
    let lastFetchTime = 0;

    const scheduleNext = (delayMs: number) => {
      if (!isMounted) return;
      if (timeoutId) window.clearTimeout(timeoutId);
      timeoutId = window.setTimeout(checkActiveSignal, delayMs);
    };

    const checkActiveSignal = async () => {
      if (!isMounted) return;
      // Pause polling when tab is hidden or offline
      if (typeof document !== 'undefined' && document.hidden) {
        scheduleNext(backoffMs);
        return;
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        scheduleNext(backoffMs);
        return;
      }
      if (isFetching) {
        scheduleNext(backoffMs);
        return;
      }

      isFetching = true;
      lastFetchTime = Date.now();
      try {
        const res = await fetch('/api/hotspot/active', { cache: 'no-store' });
        if (!isMounted) return;
        if (res.status === 429) {
          // Exponential backoff on rate limit (30s -> 60s -> 120s)
          backoffMs = Math.min(120000, backoffMs * 2);
          return;
        }
        if (res.ok) {
          backoffMs = 15000;
          const data = await res.json();
          if (!isMounted) return;
          if (data.active && data.signal) {
            setDetectedSignal({
              roomId: data.signal.roomId,
              ssid: data.signal.ssid,
              senderDeviceId: data.signal.senderDeviceId,
            });
          } else {
            setDetectedSignal(null);
          }
        }
      } catch {
        // Ignore network errors during offline / reconnect
        backoffMs = Math.min(60000, Math.max(backoffMs, 30000));
      } finally {
        isFetching = false;
        scheduleNext(backoffMs);
      }
    };

    const handleVisibilityChange = () => {
      if (!document.hidden && Date.now() - lastFetchTime > 5000) {
        if (timeoutId) window.clearTimeout(timeoutId);
        checkActiveSignal();
      }
    };

    checkActiveSignal();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      isMounted = false;
      if (timeoutId) window.clearTimeout(timeoutId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  const startHotspot = useCallback((roomId: string, secretKey: string) => {
    const origin = window.location.origin;
    const url = `${origin}/receive?hotspot=1&room=${roomId}&key=${encodeURIComponent(secretKey)}`;
    const ssid = `FastShare-Direct-${roomId}`;
    const deviceId = getDeviceId();

    setIsHotspotActive(true);
    setHotspotRoomId(roomId);
    setHotspotKey(secretKey);
    setHotspotRole('sender');
    setHotspotSsid(ssid);
    setDirectUrl(url);

    // Broadcast signal to local network server with senderDeviceId
    fetch('/api/hotspot/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId, ssid, senderDeviceId: deviceId }),
    }).catch(() => {});

    try {
      localStorage.setItem('fs_hotspot_key', secretKey);
      localStorage.setItem('fs_hotspot_sender_room', roomId);
      localStorage.setItem('fs_hotspot_sender_active', 'true');
      localStorage.setItem('fs_hotspot_sender_device_id', deviceId);
      sessionStorage.setItem(
        'fs_hotspot_session',
        JSON.stringify({
          active: true,
          roomId,
          key: secretKey,
          role: 'sender',
          ssid,
          url,
          senderDeviceId: deviceId,
        })
      );
    } catch {}

    toast.success('Hotspot Network Signal activated!', {
      icon: '📡',
      duration: 3500,
    });
  }, []);

  const registerReceiverHotspot = useCallback((roomId: string, secretKey: string = '') => {
    setIsHotspotActive(true);
    setHotspotRoomId(roomId);
    setHotspotKey(secretKey);
    setHotspotRole('receiver');
    setHotspotSsid(`FastShare-Direct-${roomId}`);

    try {
      if (secretKey) {
        localStorage.setItem('fs_hotspot_key', secretKey);
      }
      sessionStorage.setItem(
        'fs_hotspot_session',
        JSON.stringify({
          active: true,
          roomId,
          key: secretKey,
          role: 'receiver',
          ssid: `FastShare-Direct-${roomId}`,
        })
      );
    } catch {}
  }, []);

  const stopHotspot = useCallback(() => {
    setIsHotspotActive(false);
    setHotspotRoomId('');
    setHotspotKey('');
    setHotspotRole(null);
    setHotspotSsid('');
    setDirectUrl('');
    setIsPeerConnected(false);

    // Stop signal on local server
    fetch('/api/hotspot/stop', { method: 'POST' }).catch(() => {});

    try {
      sessionStorage.removeItem('fs_hotspot_session');
      localStorage.removeItem('fs_hotspot_key');
      localStorage.removeItem('fs_hotspot_sender_room');
      localStorage.removeItem('fs_hotspot_sender_active');
      localStorage.removeItem('fs_hotspot_sender_device_id');
    } catch {}

    toast('Hotspot Network turned off', {
      icon: '📴',
    });
  }, []);

  const setPeerConnectedStatus = useCallback((connected: boolean) => {
    setIsPeerConnected(connected);
  }, []);

  const isSameDeviceSignal = useCallback(
    (targetRoom?: string): boolean => {
      const roomToCheck = (targetRoom || detectedSignal?.roomId || hotspotRoomId || '').trim();
      if (!roomToCheck) return false;

      // 1. In-memory context check: If this device activated hotspot as sender for this room
      if (isHotspotActive && hotspotRole === 'sender' && hotspotRoomId === roomToCheck) {
        return true;
      }

      // 2. LocalStorage check (shared across tabs/windows on this device)
      try {
        const storedSenderRoom = localStorage.getItem('fs_hotspot_sender_room');
        const isSenderActive = localStorage.getItem('fs_hotspot_sender_active') === 'true';
        if (isSenderActive && storedSenderRoom && storedSenderRoom === roomToCheck) {
          return true;
        }

        const sessionData = sessionStorage.getItem('fs_hotspot_session');
        if (sessionData) {
          const parsed = JSON.parse(sessionData);
          if (parsed.active && parsed.role === 'sender' && parsed.roomId === roomToCheck) {
            return true;
          }
        }
      } catch {}

      // 3. Sender device ID check from network broadcast signal
      const myId = getDeviceId();
      if (detectedSignal && detectedSignal.roomId === roomToCheck) {
        if (detectedSignal.senderDeviceId && detectedSignal.senderDeviceId === myId) {
          return true;
        }
      }

      return false;
    },
    [isHotspotActive, hotspotRole, hotspotRoomId, detectedSignal]
  );

  return (
    <HotspotContext.Provider
      value={{
        isHotspotActive,
        hotspotRoomId,
        hotspotKey,
        hotspotRole,
        hotspotSsid,
        directUrl,
        isPeerConnected,
        detectedSignal,
        startHotspot,
        stopHotspot,
        setPeerConnectedStatus,
        registerReceiverHotspot,
        isSameDeviceSignal,
        myDeviceId: getDeviceId(),
      }}
    >
      {children}
    </HotspotContext.Provider>
  );
}

export function useHotspot() {
  return useContext(HotspotContext);
}
