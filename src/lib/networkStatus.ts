/**
 * Network and P2P connection status manager
 * Tracks browser online/offline status and active WebRTC/signaling health.
 */

export type NetworkStatusType = 'online' | 'offline' | 'compromised';

export interface NetworkHealthState {
  isOnline: boolean;
  status: NetworkStatusType;
  p2pAvailable: boolean;
  signalingAvailable: boolean;
  lastChecked: number;
  message?: string;
}

type NetworkListener = (state: NetworkHealthState) => void;

class NetworkStatusManager {
  private isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  private p2pAvailable = true;
  private signalingAvailable = true;
  private status: NetworkStatusType = 'online';
  private listeners: Set<NetworkListener> = new Set();
  private lastChecked = Date.now();
  private checkTimeout?: number;
  private isChecking = false;
  private backoffMs = 45000;
  private message = 'Network connection normal';

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.handleOnlineChange(true));
      window.addEventListener('offline', () => this.handleOnlineChange(false));
      this.startHealthCheck();
    }
  }

  private handleOnlineChange(online: boolean) {
    this.isOnline = online;
    if (!online) {
      this.status = 'offline';
      this.p2pAvailable = false;
      this.signalingAvailable = false;
      this.message = 'Device is offline. P2P signaling is compromised. Use Offline Mode for direct transfers.';
    } else {
      this.status = 'online';
      this.p2pAvailable = true;
      this.signalingAvailable = true;
      this.message = 'Connected to network. Online P2P available.';
    }
    this.notify();
  }

  public async checkNow(): Promise<NetworkHealthState> {
    if (this.isChecking) {
      return this.getState();
    }
    if (typeof navigator !== 'undefined') {
      this.isOnline = navigator.onLine;
    }
    if (!this.isOnline) {
      this.status = 'offline';
      this.p2pAvailable = false;
      this.signalingAvailable = false;
      this.message = 'Device is offline. P2P signaling is compromised.';
      this.notify();
      return this.getState();
    }

    this.isChecking = true;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3000);
      const res = await fetch('/api/health', { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timeoutId);

      if (res.status === 429) {
        // Back off on rate limit instead of spamming or falsely flagging network as compromised
        this.backoffMs = Math.min(180000, this.backoffMs * 2);
        return this.getState();
      }

      if (res.ok) {
        this.backoffMs = 45000;
        this.status = 'online';
        this.p2pAvailable = true;
        this.signalingAvailable = true;
        this.message = 'Network connection normal and responsive.';
      } else {
        this.backoffMs = Math.min(120000, this.backoffMs * 1.5);
        this.status = 'compromised';
        this.signalingAvailable = false;
        this.message = 'Signaling server response degraded.';
      }
    } catch {
      // In offline or local hotspot, health ping might fail but local P2P can still be checked
      if (this.isOnline) {
        this.status = 'online';
        this.p2pAvailable = true;
        this.signalingAvailable = true;
        this.message = 'Local network active.';
      }
    } finally {
      this.isChecking = false;
    }
    this.lastChecked = Date.now();
    this.notify();
    return this.getState();
  }

  private startHealthCheck() {
    const schedule = () => {
      if (this.checkTimeout) window.clearTimeout(this.checkTimeout);
      this.checkTimeout = window.setTimeout(async () => {
        if (typeof document === 'undefined' || !document.hidden) {
          await this.checkNow();
        }
        schedule();
      }, this.backoffMs);
    };
    schedule();
  }

  public reportPeerStatus(p2pState: 'connected' | 'connecting' | 'disconnected' | 'failed' | 'closed') {
    if (p2pState === 'failed' || p2pState === 'disconnected') {
      if (this.isOnline) {
        this.status = 'compromised';
        this.message = 'Active P2P connection interrupted or compromised.';
      }
    } else if (p2pState === 'connected') {
      this.status = 'online';
      this.message = 'P2P connection active and verified.';
    }
    this.notify();
  }

  public getState(): NetworkHealthState {
    return {
      isOnline: this.isOnline,
      status: this.status,
      p2pAvailable: this.status === 'online',
      signalingAvailable: this.signalingAvailable,
      lastChecked: this.lastChecked,
      message: this.message,
    };
  }

  public subscribe(listener: NetworkListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    const state = this.getState();
    this.listeners.forEach((fn) => fn(state));
  }
}

export const networkStatus = new NetworkStatusManager();
