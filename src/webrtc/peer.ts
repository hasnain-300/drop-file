import { getSocketUrl } from "./socket";

export interface PeerSignalQuality {
  level: 0 | 1 | 2 | 3 | 4; // 0=disconnected, 1=weak, 2=fair, 3=good, 4=excellent
  score: number; // 0-100%
  label: 'Disconnected' | 'Weak' | 'Fair' | 'Good' | 'Excellent';
  rttMs: number | null;
  candidateType: 'host' | 'srflx' | 'prflx' | 'relay' | 'local' | 'unknown';
  transportMode: 'p2p' | 'relay';
  packetLossPercent: number;
  lastUpdated: number;
}

export class VirtualDataChannel {
  private rtcChannel: RTCDataChannel | null = null;
  private ws: WebSocket | null = null;
  private roomId: string;
  private mode: 'p2p' | 'relay' = 'p2p';
  public onmessage: ((event: { data: any }) => void) | null = null;
  public bufferedAmountLowThreshold = 1024 * 1024; // 1MB
  private listeners: Map<string, Set<Function>> = new Map();
  public binaryType = "arraybuffer";

  constructor(roomId: string) {
    this.roomId = roomId;
  }

  public setRtcChannel(channel: RTCDataChannel) {
    this.rtcChannel = channel;
    this.rtcChannel.binaryType = "arraybuffer";
    this.rtcChannel.onmessage = (e) => {
      this.onmessage?.(e);
      this.emit('message', e);
    };
    this.rtcChannel.addEventListener("bufferedamountlow", (e) => {
      this.emit("bufferedamountlow", e);
    });
  }

  public setWebSocket(ws: WebSocket | null) {
    this.ws = ws;
  }

  public setMode(mode: 'p2p' | 'relay') {
    this.mode = mode;
    console.log(`[Transport] Active mode set to: ${mode}`);
  }

  public get currentMode(): 'p2p' | 'relay' {
    return this.mode;
  }

  public get isRtcOpen(): boolean {
    return !!this.rtcChannel && this.rtcChannel.readyState === 'open';
  }

  public get readyState(): 'open' | 'connecting' | 'closing' | 'closed' {
    if (this.mode === 'p2p' && this.rtcChannel) {
      if (this.rtcChannel.readyState === 'open') return 'open';
      if (this.ws && this.ws.readyState === WebSocket.OPEN) return 'open';
      return this.rtcChannel.readyState;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return 'open';
    }
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
      return 'connecting';
    }
    return 'closed';
  }

  public get bufferedAmount(): number {
    if (this.mode === 'p2p' && this.rtcChannel) {
      return this.rtcChannel.bufferedAmount;
    }
    return this.ws?.bufferedAmount || 0;
  }

  public send(data: string | ArrayBuffer) {
    // 1. If in P2P mode and dataChannel is open, send direct P2P
    if (this.mode === 'p2p' && this.rtcChannel && this.rtcChannel.readyState === 'open') {
      try {
        this.rtcChannel.send(data as any);
        return;
      } catch (err) {
        console.warn("[Transport] Direct P2P send failed, falling back to relay", err);
      }
    }

    // 2. Fallback to high-speed relay over WebSocket (100% reliable on mobile hotspots)
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        if (typeof data === 'string') {
          this.ws.send(JSON.stringify({
            type: "relay-data",
            room: this.roomId,
            payload: data
          }));
        } else {
          this.ws.send(data);
        }

        // Handle buffer notifications for file sender
        if (this.bufferedAmount < this.bufferedAmountLowThreshold) {
          setTimeout(() => this.emit("bufferedamountlow", {}), 10);
        }
      } catch (e) {
        console.error("[Transport] WebSocket send error", e);
      }
    } else {
      console.warn("[Transport] No open channel available to send data");
    }
  }

  public dispatchRelayMessage(data: string | ArrayBuffer) {
    const event = { data };
    this.onmessage?.(event);
    this.emit('message', event);
  }

  public addEventListener(type: string, listener: Function) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(listener);
  }

  public removeEventListener(type: string, listener: Function) {
    this.listeners.get(type)?.delete(listener);
  }

  private emit(type: string, event: any) {
    this.listeners.get(type)?.forEach((fn) => {
      try {
        fn(event);
      } catch (e) {
        console.error(e);
      }
    });
  }
}

export class PeerConnection {
  private pc: RTCPeerConnection;
  private ws: WebSocket | null = null;
  public roomId: string;
  private isInitiator: boolean;
  private iceCandidateQueue: RTCIceCandidate[] = [];
  private signalQueue: any[] = [];
  private isClosing = false;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private isManualMode = false;
  
  public dataChannel: VirtualDataChannel;
  public onDataChannel?: (channel: VirtualDataChannel) => void;
  public onConnectionStateChange?: (state: RTCPeerConnectionState | 'connected' | 'connecting' | 'disconnected' | 'failed' | 'closed') => void;
  public onPeerLeft?: () => void;
  public sendMessage?: (message: any) => Promise<void>;
  public onDisconnect?: (reason?: string) => void;
  public onError?: (message: string) => void;
  public onManualSignal?: (signal: string) => void;
  public onTransportModeChange?: (mode: 'p2p' | 'relay') => void;
  public onInactivityTick?: (remainingSeconds: number, isTransferring: boolean) => void;
  public onSignalQualityChange?: (quality: PeerSignalQuality) => void;
  public onStatusMessage?: (message: string) => void;

  private pingInterval?: number;
  private wsPingInterval?: number;
  private inactivityCheckInterval?: number;
  private inactivityCloseTimer?: number;
  private relayFallbackTimer?: number;
  private offerTimer?: number;
  private wsReconnectTimer?: number;
  private lastActivityTime = Date.now();
  private INACTIVITY_LIMIT = 60 * 1000; // Default 1 minute (60 seconds); 0 = disabled
  private hasTriggeredInactivity = false;
  private isTransferring = false;
  private isHandshakeEstablished = false;
  private isPeerPresent = false;
  private isP2PConnected = false;
  private isRelayActive = false;
  private hasNotifiedConnected = false;
  public connectionMode: 'p2p' | 'relay' = 'p2p';
  private signalQuality: PeerSignalQuality = {
    level: 0,
    score: 0,
    label: 'Disconnected',
    rttMs: null,
    candidateType: 'unknown',
    transportMode: 'p2p',
    packetLossPercent: 0,
    lastUpdated: Date.now()
  };
  private recentRtts: number[] = [];

  constructor(roomId: string, isInitiator: boolean, isManualMode = false) {
    this.roomId = roomId;
    this.isInitiator = isInitiator;
    this.isManualMode = isManualMode;
    this.dataChannel = new VirtualDataChannel(roomId);

    const customTurnUrl = import.meta.env.VITE_TURN_SERVER_URL;
    const customTurnUser = import.meta.env.VITE_TURN_USERNAME;
    const customTurnCred = import.meta.env.VITE_TURN_CREDENTIAL;

    const iceServers: RTCIceServer[] = [
      ...(customTurnUrl
        ? [
            {
              urls: (customTurnUrl as string).split(",").map((u: string) => u.trim()),
              ...(customTurnUser ? { username: customTurnUser as string } : {}),
              ...(customTurnCred ? { credential: customTurnCred as string } : {})
            }
          ]
        : []),
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun2.l.google.com:19302" },
      { urls: "stun:stun3.l.google.com:19302" },
      { urls: "stun:stun4.l.google.com:19302" },
      { urls: "stun:stun.cloudflare.com:3478" },
      { urls: "stun:stun.services.mozilla.com" },
      { urls: "stun:stun.nextcloud.com:443" },
      { urls: "stun:stun.syncthing.net:3478" },
      // Open Relay Project public fallback TURN servers
      {
        urls: [
          "turn:openrelay.metered.ca:80",
          "turn:openrelay.metered.ca:443",
          "turn:openrelay.metered.ca:443?transport=tcp"
        ],
        username: "openrelayproject",
        credential: "openrelayproject"
      }
    ];

    this.pc = new RTCPeerConnection({
      iceServers,
      iceCandidatePoolSize: 10
    });

    this.setupPeerConnection();

    if (!this.isManualMode) {
      this.setupWebSocket();
    }

    this.startInactivityMonitoring();
  }

  public resetActivity() {
    this.lastActivityTime = Date.now();
    this.hasTriggeredInactivity = false;
    if (this.isP2PConnected || this.isRelayActive) {
      this.onInactivityTick?.(this.getRemainingInactivitySeconds(), this.isTransferring);
    }
  }

  public setInactivityLimit(seconds: number) {
    this.INACTIVITY_LIMIT = seconds > 0 ? seconds * 1000 : 0;
    this.lastActivityTime = Date.now();
    this.hasTriggeredInactivity = false;
    if (this.isP2PConnected || this.isRelayActive) {
      this.onInactivityTick?.(this.getRemainingInactivitySeconds(), this.isTransferring);
    }
  }

  public getInactivityLimitSeconds(): number {
    return this.INACTIVITY_LIMIT > 0 ? Math.round(this.INACTIVITY_LIMIT / 1000) : 0;
  }

  public setTransferring(active: boolean) {
    this.isTransferring = active;
    if (active) {
      this.resetActivity();
    }
  }

  public getRemainingInactivitySeconds(): number {
    if (this.INACTIVITY_LIMIT <= 0) return 0;
    const elapsed = Date.now() - this.lastActivityTime;
    return Math.max(0, Math.ceil((this.INACTIVITY_LIMIT - elapsed) / 1000));
  }

  public getSignalQuality(): PeerSignalQuality {
    return { ...this.signalQuality };
  }

  public reportPingRtt(rtt: number, candidateType?: string | null) {
    if (this.isClosing) return;
    if (rtt > 0 && rtt < 10000) {
      this.recentRtts.push(rtt);
      if (this.recentRtts.length > 5) this.recentRtts.shift();
      const avgRtt = Math.round(this.recentRtts.reduce((a, b) => a + b, 0) / this.recentRtts.length);
      this.updateSignalQuality(avgRtt, candidateType);
    }
  }

  public async measureWebRTCStats() {
    if (this.isClosing) return;
    try {
      if (!this.pc) return;
      const stats = await this.pc.getStats();
      let currentRtt: number | null = null;
      let candidateType: string | null = null;
      let packetsLost = 0;
      let packetsReceived = 0;

      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && (report.state === 'succeeded' || report.nominated)) {
          if (typeof report.currentRoundTripTime === 'number') {
            currentRtt = Math.round(report.currentRoundTripTime * 1000);
          } else if (typeof report.totalRoundTripTime === 'number' && report.responsesReceived > 0) {
            currentRtt = Math.round((report.totalRoundTripTime / report.responsesReceived) * 1000);
          }
        }
        if (report.type === 'remote-candidate' || report.type === 'local-candidate') {
          if (report.candidateType) {
            candidateType = report.candidateType;
          }
        }
        if (report.type === 'inbound-rtp' || report.type === 'data-channel') {
          if (typeof report.packetsLost === 'number') packetsLost += report.packetsLost;
          if (typeof report.packetsReceived === 'number') packetsReceived += report.packetsReceived;
        }
      });

      const totalPackets = packetsReceived + packetsLost;
      const lossPercent = totalPackets > 0 ? Math.round((packetsLost / totalPackets) * 100) : 0;

      if (currentRtt !== null) {
        this.reportPingRtt(currentRtt, candidateType);
      } else {
        this.updateSignalQuality(undefined, candidateType, lossPercent);
      }
    } catch (e) {
      // Ignore stats error if peer connection closed
    }
  }

  private updateSignalQuality(
    rtt?: number,
    candType?: string | null,
    lossPercent = 0
  ) {
    const isConn =
      this.pc.connectionState === 'connected' ||
      this.pc.iceConnectionState === 'connected' ||
      (this.dataChannel && this.dataChannel.readyState === 'open');

    if (!isConn) {
      this.signalQuality = {
        level: 0,
        score: 0,
        label: 'Disconnected',
        rttMs: null,
        candidateType: 'unknown',
        transportMode: this.connectionMode,
        packetLossPercent: 0,
        lastUpdated: Date.now()
      };
      this.onSignalQualityChange?.(this.signalQuality);
      return;
    }

    const effectiveRtt =
      rtt !== undefined
        ? rtt
        : (this.signalQuality.rttMs ?? (this.connectionMode === 'p2p' ? 12 : 55));

    let mappedCandType: PeerSignalQuality['candidateType'] = 'unknown';
    if (candType === 'host') mappedCandType = 'host';
    else if (candType === 'srflx') mappedCandType = 'srflx';
    else if (candType === 'prflx') mappedCandType = 'prflx';
    else if (candType === 'relay') mappedCandType = 'relay';
    else if (this.connectionMode === 'relay') mappedCandType = 'relay';
    else if (this.connectionMode === 'p2p') mappedCandType = 'host';

    let level: 1 | 2 | 3 | 4 = 4;
    let label: PeerSignalQuality['label'] = 'Excellent';
    let score = 98;

    if (effectiveRtt <= 35 && lossPercent <= 1) {
      level = 4;
      label = 'Excellent';
      score = Math.max(90, Math.min(100, Math.round(100 - (effectiveRtt / 35) * 8)));
    } else if (effectiveRtt <= 90 && lossPercent <= 5) {
      level = 3;
      label = 'Good';
      score = Math.max(75, Math.min(89, Math.round(89 - ((effectiveRtt - 35) / 55) * 14)));
    } else if (effectiveRtt <= 220 && lossPercent <= 15) {
      level = 2;
      label = 'Fair';
      score = Math.max(50, Math.min(74, Math.round(74 - ((effectiveRtt - 90) / 130) * 24)));
    } else {
      level = 1;
      label = 'Weak';
      score = Math.max(15, Math.min(49, Math.round(49 - Math.min(30, ((effectiveRtt - 220) / 280) * 30))));
    }

    this.signalQuality = {
      level,
      score,
      label,
      rttMs: effectiveRtt,
      candidateType: mappedCandType,
      transportMode: this.connectionMode,
      packetLossPercent: lossPercent,
      lastUpdated: Date.now()
    };

    this.onSignalQualityChange?.(this.signalQuality);
  }

  private startInactivityMonitoring() {
    if (this.inactivityCheckInterval) {
      window.clearInterval(this.inactivityCheckInterval);
    }

    this.inactivityCheckInterval = window.setInterval(() => {
      if (this.isClosing) return;

      // CRITICAL: Only enforce inactivity disconnect while a peer is actually connected.
      // Never kill a waiting sender room before a receiver has even had a chance to connect!
      if (!this.isP2PConnected && !this.isRelayActive) {
        this.lastActivityTime = Date.now();
        this.hasTriggeredInactivity = false;
        return;
      }

      // Disabled when user selects "Off" (0 seconds)
      if (this.INACTIVITY_LIMIT <= 0) {
        this.lastActivityTime = Date.now();
        this.onInactivityTick?.(0, this.isTransferring);
        return;
      }

      if (this.isTransferring) {
        // While files are transferring, keep activity alive
        this.lastActivityTime = Date.now();
        this.hasTriggeredInactivity = false;
        this.onInactivityTick?.(this.getRemainingInactivitySeconds(), true);
        return;
      }

      const elapsed = Date.now() - this.lastActivityTime;
      const remainingSeconds = Math.max(0, Math.ceil((this.INACTIVITY_LIMIT - elapsed) / 1000));

      this.onInactivityTick?.(remainingSeconds, false);

      if (elapsed >= this.INACTIVITY_LIMIT && !this.hasTriggeredInactivity) {
        this.hasTriggeredInactivity = true;
        console.log("[Inactivity] Idle timeout reached. Disconnecting session...");
        try {
          this.sendMessage?.({ type: 'disconnect', reason: 'inactivity' }).catch(() => {});
        } catch (e) {}

        this.onDisconnect?.('inactivity');
        // Small delay so the partner peer receives the inactivity disconnect message before socket closes
        if (this.inactivityCloseTimer) window.clearTimeout(this.inactivityCloseTimer);
        this.inactivityCloseTimer = window.setTimeout(() => {
          this.close();
        }, 180);
      }
    }, 1000);
  }

  private setupWebSocket() {
    if (this.isClosing || this.isManualMode) return;

    if (this.wsReconnectTimer) {
      window.clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = undefined;
    }

    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch (e) {}
      this.ws = null;
    }

    const socketUrl = getSocketUrl();
    console.log("[WS] Connecting to signaling server:", socketUrl);
    this.onStatusMessage?.('Connecting to signaling server...');

    try {
      this.ws = new WebSocket(socketUrl);
    } catch (err) {
      console.error("[WS] Failed to construct WebSocket", err);
      this.scheduleReconnect();
      return;
    }

    this.dataChannel.setWebSocket(this.ws);
    
    // Set binaryType to arraybuffer so file chunks are received as ArrayBuffer
    this.ws.binaryType = "arraybuffer";

    this.ws.onopen = () => {
      if (this.isClosing) return;
      console.log("[WS] Signaling WebSocket opened for room:", this.roomId);
      this.reconnectAttempts = 0;
      this.onStatusMessage?.(
        this.isInitiator
          ? 'Waiting for receiver to enter code...'
          : `Joined room #${this.roomId}. Waiting for sender...`
      );
      this.ws?.send(JSON.stringify({ type: "join", room: this.roomId }));
      
      // Send queued signals
      while (this.signalQueue.length > 0) {
        const payload = this.signalQueue.shift();
        this.sendSignal(payload);
      }

      // WebSocket keepalive ping every 15s
      if (this.wsPingInterval) window.clearInterval(this.wsPingInterval);
      this.wsPingInterval = window.setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: "ws-ping" }));
        }
      }, 15000);
    };

    this.ws.onmessage = async (event) => {
      if (this.isClosing) return;

      // 1. If binary message, it's a file chunk relayed via WebSocket
      if (event.data instanceof ArrayBuffer) {
        this.resetActivity();
        this.dataChannel.dispatchRelayMessage(event.data);
        return;
      }

      // 2. Text message
      try {
        const data = JSON.parse(event.data);
        if (data.type === "ws-pong") {
          return;
        }
        if (data.type === "error") {
          this.onError?.(data.message);
          this.onConnectionStateChange?.('failed');
          return;
        }

        if (data.type === "peer-joined") {
          console.log("[WS] Peer joined room. Exchanging handshake...");
          this.isPeerPresent = true;
          this.resetActivity();
          this.onStatusMessage?.('Partner found! Establishing secure connection...');
          
          // Send relay handshake immediately so both peers know partner is live
          if (this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({
              type: "relay-data",
              room: this.roomId,
              payload: JSON.stringify({
                type: "__relay_handshake__",
                from: this.isInitiator ? "initiator" : "responder"
              })
            }));
          }

          // Fallback timer: if direct WebRTC P2P does not connect within 2.5s (common on mobile hotspots,
          // carrier NATs, and separate networks), automatically activate high-speed WebSocket Relay mode!
          if (this.relayFallbackTimer) window.clearTimeout(this.relayFallbackTimer);
          this.relayFallbackTimer = window.setTimeout(() => {
            if (!this.isClosing && !this.isP2PConnected && !this.isRelayActive && this.ws?.readyState === WebSocket.OPEN) {
              console.log("[Connection] Direct P2P still pending. Activating high-speed Relay mode...");
              this.activateRelayMode();
            }
          }, 2500);

          if (this.isInitiator && !this.isP2PConnected) {
            if (this.offerTimer) window.clearTimeout(this.offerTimer);
            this.offerTimer = window.setTimeout(() => {
              if (!this.isClosing && !this.isP2PConnected && this.pc.signalingState === 'stable') {
                this.createOffer();
              }
            }, 250);
          }
        } else if (data.type === "peer-left") {
          console.log("[WS] Peer left room");
          this.isPeerPresent = false;
          this.isHandshakeEstablished = false;
          if (this.relayFallbackTimer) {
            window.clearTimeout(this.relayFallbackTimer);
            this.relayFallbackTimer = undefined;
          }
          // Only notify disconnect if we weren't keeping an active direct P2P link
          if (!this.isP2PConnected) {
            this.isRelayActive = false;
            this.hasNotifiedConnected = false;
            this.stopPing();
            this.onPeerLeft?.();
            this.onConnectionStateChange?.('disconnected');
          }
        } else if (data.type === "signal") {
          this.isPeerPresent = true;
          this.resetActivity();
          await this.handleSignal(data.payload);
        } else if (data.type === "relay-data") {
          // Do NOT blindly reset inactivity here: pings, pongs, handshakes, and encrypted
          // battery heartbeats must NOT keep an idle session alive. Real activity is reset
          // in Send/Receive after decrypting non-heartbeat messages and on binary file chunks.
          if (typeof data.payload === 'string') {
            try {
              const parsed = JSON.parse(data.payload);
              if (parsed.type === "__relay_handshake__") {
                console.log("[Relay] Handshake received from peer");
                this.isPeerPresent = true;
                this.isHandshakeEstablished = true;
                // Acknowledge handshake so partner can connect immediately too
                if (this.ws?.readyState === WebSocket.OPEN) {
                  this.ws.send(JSON.stringify({
                    type: "relay-data",
                    room: this.roomId,
                    payload: JSON.stringify({
                      type: "__relay_handshake_ack__",
                      from: this.isInitiator ? "initiator" : "responder"
                    })
                  }));
                }
                // Give direct P2P a short 1.2s head start, otherwise connect immediately via relay
                if (!this.isP2PConnected && !this.isRelayActive) {
                  if (this.relayFallbackTimer) window.clearTimeout(this.relayFallbackTimer);
                  this.relayFallbackTimer = window.setTimeout(() => {
                    if (!this.isClosing && !this.isP2PConnected && !this.isRelayActive && this.ws?.readyState === WebSocket.OPEN) {
                      this.activateRelayMode();
                    }
                  }, 1200);
                }
                return;
              }
              if (parsed.type === "__relay_handshake_ack__") {
                console.log("[Relay] Handshake ACK received from peer");
                this.isPeerPresent = true;
                this.isHandshakeEstablished = true;
                if (!this.isP2PConnected && !this.isRelayActive) {
                  if (this.relayFallbackTimer) window.clearTimeout(this.relayFallbackTimer);
                  this.relayFallbackTimer = window.setTimeout(() => {
                    if (!this.isClosing && !this.isP2PConnected && !this.isRelayActive && this.ws?.readyState === WebSocket.OPEN) {
                      this.activateRelayMode();
                    }
                  }, 1200);
                }
                return;
              }
              if (parsed.type === 'ping') {
                // Heartbeat ping with timestamp for RTT latency measurement
                if (parsed.sendTime && this.ws?.readyState === WebSocket.OPEN) {
                  this.ws.send(JSON.stringify({
                    type: "relay-data",
                    room: this.roomId,
                    payload: JSON.stringify({ type: 'pong', sendTime: parsed.sendTime })
                  }));
                }
                return;
              }
              if (parsed.type === 'pong') {
                if (parsed.sendTime) {
                  const rtt = Math.max(1, Date.now() - parsed.sendTime);
                  this.reportPingRtt(rtt, 'relay');
                }
                return;
              }
            } catch (e) {}
          }
          // If receiving real relayed data before timer expired, activate relay immediately so message isn't lost!
          if (!this.isP2PConnected && !this.isRelayActive) {
            this.activateRelayMode();
          }
          this.dataChannel.dispatchRelayMessage(data.payload);
        }
      } catch (e) {
        console.error("Signaling message error", e);
      }
    };

    this.ws.onerror = (err) => {
      console.error("[WS] Signaling WebSocket error", err);
      this.onStatusMessage?.('Signaling server connection error. Retrying...');
    };

    this.ws.onclose = () => {
      console.log("[WS] Signaling WebSocket closed");
      if (this.wsPingInterval) {
        window.clearInterval(this.wsPingInterval);
        this.wsPingInterval = undefined;
      }
      if (!this.isClosing && !this.isManualMode) {
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect() {
    if (this.isClosing || this.isManualMode) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      if (!this.isP2PConnected) {
        this.onStatusMessage?.('Unable to reach signaling server. Check your connection and try again.');
        this.onConnectionStateChange?.('failed');
      }
      return;
    }
    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(1.6, this.reconnectAttempts), 6000);
    this.onStatusMessage?.(`Reconnecting to server (${this.reconnectAttempts}/${this.maxReconnectAttempts})...`);
    if (this.wsReconnectTimer) window.clearTimeout(this.wsReconnectTimer);
    this.wsReconnectTimer = window.setTimeout(() => {
      this.setupWebSocket();
    }, delay);
  }

  private activateRelayMode() {
    if (this.isClosing || this.isP2PConnected || this.isRelayActive) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    if (this.relayFallbackTimer) {
      window.clearTimeout(this.relayFallbackTimer);
      this.relayFallbackTimer = undefined;
    }

    console.log("[Connection] Activating high-speed Relay mode");
    this.isRelayActive = true;
    this.connectionMode = 'relay';
    this.dataChannel.setMode('relay');
    this.resetActivity();
    this.startPing();
    this.onTransportModeChange?.('relay');
    this.onStatusMessage?.('Connected via high-speed secure relay');
    this.onDataChannel?.(this.dataChannel);
    if (!this.hasNotifiedConnected) {
      this.hasNotifiedConnected = true;
      this.onConnectionStateChange?.('connected');
    }
  }

  private activateP2PMode() {
    if (this.isClosing) return;
    if (this.relayFallbackTimer) {
      window.clearTimeout(this.relayFallbackTimer);
      this.relayFallbackTimer = undefined;
    }

    const wasAlreadyP2P = this.isP2PConnected;
    this.isP2PConnected = true;
    this.isRelayActive = false;
    this.connectionMode = 'p2p';
    this.dataChannel.setMode('p2p');
    this.resetActivity();
    this.startPing();
    this.onTransportModeChange?.('p2p');
    this.onStatusMessage?.('Connected directly (P2P)');
    if (!wasAlreadyP2P) {
      this.onDataChannel?.(this.dataChannel);
    }
    if (!this.hasNotifiedConnected) {
      this.hasNotifiedConnected = true;
      this.onConnectionStateChange?.('connected');
    }
  }

  private setupPeerConnection() {
    this.pc.onicecandidate = (event) => {
      if (event.candidate) {
        // Send candidate
        this.sendSignal({ candidate: event.candidate });
      } else {
        // ICE gathering complete - useful for manual offline signaling
        if (this.isManualMode || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
          if (this.pc.localDescription) {
            this.onManualSignal?.(JSON.stringify({ sdp: this.pc.localDescription }));
          }
        }
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      console.log("[WebRTC] ICE Connection State:", this.pc.iceConnectionState);
      if (this.pc.iceConnectionState === 'failed') {
        console.warn("[WebRTC] ICE failed (likely mobile hotspot NAT loopback or carrier NAT)");
        if (!this.isManualMode && this.ws?.readyState === WebSocket.OPEN) {
          if (!this.isP2PConnected) {
            this.activateRelayMode();
          }
        } else if (!this.isRelayActive && !this.isP2PConnected) {
          this.onConnectionStateChange?.('failed');
        }
      }
    };

    this.pc.onconnectionstatechange = () => {
      console.log("[WebRTC] Peer Connection State:", this.pc.connectionState);
      const state = this.pc.connectionState;
      
      if (state === 'connected') {
        // Only promote to P2P if data channel is also open (avoid premature switch before dc opens)
        if (this.dataChannel.isRtcOpen) {
          this.activateP2PMode();
        }
      } else if (state === 'disconnected') {
        this.isP2PConnected = false;
        // If WebSocket relay is available, seamlessly fall back to Relay mode without dropping session!
        if (!this.isManualMode && this.ws?.readyState === WebSocket.OPEN) {
          if (!this.isRelayActive) {
            this.activateRelayMode();
          }
        } else if (!this.isRelayActive) {
          this.hasNotifiedConnected = false;
          this.onConnectionStateChange?.(state);
        }
      } else if (state === 'failed') {
        this.isP2PConnected = false;
        if (!this.isManualMode && this.ws?.readyState === WebSocket.OPEN) {
          if (!this.isRelayActive) {
            this.activateRelayMode();
          }
        } else if (!this.isRelayActive) {
          this.hasNotifiedConnected = false;
          this.onConnectionStateChange?.(state);
        }
      } else if (state === 'closed') {
        this.isP2PConnected = false;
        if (!this.isRelayActive) {
          this.stopPing();
          this.hasNotifiedConnected = false;
          this.onConnectionStateChange?.(state);
        }
      }
    };

    if (this.isInitiator) {
      const rtcDc = this.pc.createDataChannel("fileTransfer", {
        ordered: true
      });
      this.dataChannel.setRtcChannel(rtcDc);
      rtcDc.onopen = () => {
        console.log("[WebRTC] Initiator DataChannel opened (P2P active)");
        this.activateP2PMode();
      };
      rtcDc.onclose = () => {
        if (this.isP2PConnected && !this.isClosing) {
          this.isP2PConnected = false;
          if (!this.isManualMode && this.ws?.readyState === WebSocket.OPEN) {
            this.activateRelayMode();
          }
        }
      };
    } else {
      this.pc.ondatachannel = (event) => {
        console.log("[WebRTC] Responder DataChannel received (P2P active)");
        this.dataChannel.setRtcChannel(event.channel);
        if (event.channel.readyState === 'open') {
          this.activateP2PMode();
        }
        event.channel.onopen = () => {
          this.activateP2PMode();
        };
        event.channel.onclose = () => {
          if (this.isP2PConnected && !this.isClosing) {
            this.isP2PConnected = false;
            if (!this.isManualMode && this.ws?.readyState === WebSocket.OPEN) {
              this.activateRelayMode();
            }
          }
        };
      };
    }
  }

  private startPing() {
    this.stopPing();
    // Immediate initial stats & signal check
    this.updateSignalQuality();
    this.measureWebRTCStats();

    // Heartbeat & signal quality check every 2.5 seconds
    this.pingInterval = window.setInterval(async () => {
      try {
        const sendTime = Date.now();
        if (this.connectionMode === 'p2p' && this.dataChannel.readyState === 'open') {
          this.dataChannel.send(JSON.stringify({ type: 'ping', sendTime }));
        } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({
            type: "relay-data",
            room: this.roomId,
            payload: JSON.stringify({ type: 'ping', sendTime })
          }));
        }

        if (this.pc && (this.pc.connectionState === 'connected' || this.pc.iceConnectionState === 'connected')) {
          await this.measureWebRTCStats();
        }
      } catch (e) {}
    }, 2500);
  }

  private stopPing() {
    if (this.pingInterval) {
      window.clearInterval(this.pingInterval);
      this.pingInterval = undefined;
    }
  }

  public async createManualOffer() {
    this.isManualMode = true;
    try {
      if (this.isClosing || !this.pc || this.pc.signalingState === 'closed') return;
      if (this.pc.signalingState !== 'stable') {
        console.warn(`[WebRTC] Cannot create manual offer while signalingState is '${this.pc.signalingState}'`);
        return;
      }
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      
      if (this.pc.iceGatheringState === 'complete') {
        this.onManualSignal?.(JSON.stringify({ sdp: this.pc.localDescription }));
      }
      
      setTimeout(() => {
        if (this.pc.iceGatheringState !== 'complete' && this.pc.localDescription) {
          this.onManualSignal?.(JSON.stringify({ sdp: this.pc.localDescription }));
        }
      }, 5000);
    } catch (err) {
      console.error("Error creating manual offer", err);
    }
  }

  public async setManualSignal(signalStr: string) {
    this.isManualMode = true;
    
    if (this.ws) {
      try { this.ws.close(); } catch(e) {}
      this.ws = null;
    }
    if (this.wsPingInterval) window.clearInterval(this.wsPingInterval);

    try {
      const signal = JSON.parse(signalStr);
      await this.handleSignal(signal);
    } catch (err) {
      console.error("Error setting manual signal", err);
      this.onError?.("Invalid connection string");
    }
  }

  private async createOffer(iceRestart = false) {
    try {
      if (this.isClosing || !this.pc || this.pc.signalingState === 'closed') return;
      if (this.pc.signalingState !== 'stable') {
        console.warn(`[WebRTC] Cannot create offer while signalingState is '${this.pc.signalingState}'`);
        return;
      }
      const offer = await this.pc.createOffer({ iceRestart });
      await this.pc.setLocalDescription(offer);
      this.sendSignal({ sdp: this.pc.localDescription });
    } catch (err) {
      console.error("Error creating offer", err);
    }
  }

  private async handleSignal(signal: any) {
    if (!signal) return;
    if (this.isClosing || !this.pc || this.pc.signalingState === 'closed') return;

    try {
      if (signal.sdp) {
        const sdpType = signal.sdp.type;

        // 1. Guard against unexpected state for Answer / Pranswer:
        // Remote answer can only be applied when expecting an answer ('have-local-offer' or 'have-remote-pranswer')
        if (sdpType === "answer" || sdpType === "pranswer") {
          if (this.pc.signalingState !== "have-local-offer" && this.pc.signalingState !== "have-remote-pranswer") {
            console.warn(
              `[WebRTC] Received '${sdpType}' while signalingState is '${this.pc.signalingState}'. Ignoring duplicate or late answer.`
            );
            return;
          }
        }

        // 2. Guard against unexpected state for Offer (glare / collision handling):
        if (sdpType === "offer") {
          if (this.pc.signalingState !== "stable") {
            if (!this.isInitiator) {
              console.log("[WebRTC] Offer collision detected (glare). Rolling back local offer as responder.");
              try {
                await this.pc.setLocalDescription({ type: "rollback" });
              } catch (rollbackErr) {
                console.warn("[WebRTC] Rollback error:", rollbackErr);
              }
            } else {
              console.warn("[WebRTC] Offer collision detected (glare). Ignoring colliding remote offer as initiator.");
              return;
            }
          }
        }

        await this.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));

        if (sdpType === "offer" && this.pc.signalingState === "have-remote-offer") {
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          
          if (!this.isManualMode && this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.sendSignal({ sdp: this.pc.localDescription });
          } else {
            if (this.pc.iceGatheringState === 'complete') {
              this.onManualSignal?.(JSON.stringify({ sdp: this.pc.localDescription }));
            }
            setTimeout(() => {
              if (this.pc.iceGatheringState !== 'complete' && this.pc.localDescription) {
                this.onManualSignal?.(JSON.stringify({ sdp: this.pc.localDescription }));
              }
            }, 5000);
          }
        }
        
        // Process queued candidates one by one safely
        while (this.iceCandidateQueue.length > 0) {
          const candidate = this.iceCandidateQueue.shift();
          if (candidate && !this.isClosing) {
            try {
              await this.pc.addIceCandidate(candidate);
            } catch (e) {
              console.warn("[WebRTC] Could not add queued candidate", e);
            }
          }
        }
      } else if (signal.candidate) {
        if (this.isClosing) return;
        // Only add non-empty candidates
        if (signal.candidate.candidate) {
          const candidate = new RTCIceCandidate(signal.candidate);
          if (this.pc.remoteDescription && this.pc.remoteDescription.type) {
            try {
              await this.pc.addIceCandidate(candidate);
            } catch (e) {
              console.warn("[WebRTC] Could not add ICE candidate", e);
            }
          } else {
            this.iceCandidateQueue.push(candidate);
          }
        }
      }
    } catch (err) {
      console.error("Error handling signal", err);
    }
  }

  private sendSignal(payload: any) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        type: "signal",
        room: this.roomId,
        payload
      }));
    } else {
      this.signalQueue.push(payload);
    }
  }

  public close() {
    this.isClosing = true;
    this.stopPing();
    if (this.wsPingInterval) {
      window.clearInterval(this.wsPingInterval);
      this.wsPingInterval = undefined;
    }
    if (this.inactivityCheckInterval) {
      window.clearInterval(this.inactivityCheckInterval);
      this.inactivityCheckInterval = undefined;
    }
    if (this.inactivityCloseTimer) {
      window.clearTimeout(this.inactivityCloseTimer);
      this.inactivityCloseTimer = undefined;
    }
    if (this.relayFallbackTimer) {
      window.clearTimeout(this.relayFallbackTimer);
      this.relayFallbackTimer = undefined;
    }
    if (this.offerTimer) {
      window.clearTimeout(this.offerTimer);
      this.offerTimer = undefined;
    }
    if (this.wsReconnectTimer) {
      window.clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = undefined;
    }
    
    try {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "leave", room: this.roomId }));
      }
    } catch (e) {}

    try {
      if (this.ws) {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
        this.ws = null;
      }
    } catch (e) {}

    try {
      this.pc.close();
    } catch (e) {}
  }
}
