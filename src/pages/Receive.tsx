import React, { useEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { PeerConnection, PeerSignalQuality } from '../webrtc/peer';
import { FileReceiver } from '../webrtc/fileReceiver';
import { FileQueue, FileQueueItem } from '../components/FileQueue';
import { SignalStrengthIndicator } from '../components/SignalStrengthIndicator';
import { PeerBatteryIndicator, LowBatteryAlertBanner } from '../components/PeerBatteryIndicator';
import { SameDeviceAlertModal } from '../components/SameDeviceAlertModal';
import { subscribeLocalBattery, PeerBatteryState } from '../lib/battery';
import { Download, AlertCircle, RefreshCw, KeyRound, Lock, QrCode, Scan, ArrowLeft, File, CheckCircle, Wifi, WifiOff, ShieldCheck, Clock, Radio, AlertTriangle } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { QRCodeSVG } from 'qrcode.react';
import { Html5QrcodeScanner } from 'html5-qrcode';
import { decryptText, encryptText, normalizeEncryptionKey } from '../lib/crypto';
import { addHistoryRecord, updateHistoryRecord } from '../lib/db';
import { networkStatus } from '../lib/networkStatus';
import { TransferRateChart } from '../components/TransferRateChart';
import { useHotspot } from '../context/HotspotContext';
import { useIdleTimer } from '../context/IdleTimerContext';
import { v4 as uuidv4 } from 'uuid';
import { motion, AnimatePresence } from 'motion/react';

export function Receive() {
  const { roomId } = useParams<{ roomId: string }>();
  const location = useLocation();
  const [encryptionKey, setEncryptionKey] = useState<string>(() => {
    const raw = location.hash.slice(1);
    try { return decodeURIComponent(raw); } catch { return raw; }
  });
  const navigate = useNavigate();
  const { 
    isHotspotActive, 
    hotspotRoomId, 
    hotspotKey, 
    detectedSignal, 
    registerReceiverHotspot, 
    setPeerConnectedStatus, 
    stopHotspot,
    isSameDeviceSignal 
  } = useHotspot();
  const { idleLimitSeconds, remainingSeconds: globalIdleCountdown, isTransferring: globalIsTransferring, registerPeer, unregisterPeer, updateTick } = useIdleTimer();
  
  const [peerConnected, setPeerConnected] = useState(false);
  const [files, setFiles] = useState<FileQueueItem[]>([]);
  const [status, setStatus] = useState<'scanning' | 'connecting' | 'connected' | 'error'>('connecting');
  const [connectionDetail, setConnectionDetail] = useState<string>('Establishing secure WebRTC connection');
  const [showSameDeviceAlert, setShowSameDeviceAlert] = useState(false);
  const [blockedRoomId, setBlockedRoomId] = useState('');
  const [isManualMode, setIsManualMode] = useState(false);
  const userToggledMode = useRef(false);
  const [offlineRoomInput, setOfflineRoomInput] = useState('');
  const [localSdp, setLocalSdp] = useState('');
  const [remoteSdp, setRemoteSdp] = useState('');
  const [manualKey, setManualKey] = useState(() => {
    try {
      return sessionStorage.getItem('fs_receiver_manual_key') || '';
    } catch {
      return '';
    }
  });
  const [isGatheringIce, setIsGatheringIce] = useState(false);
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [showQr, setShowQr] = useState(false);
  const [showScanner, setShowScanner] = useState(false);
  const [pin, setPin] = useState(['', '', '', '']);
  const pinRefs = [
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null)
  ];
  
  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const [transportMode, setTransportMode] = useState<'p2p' | 'relay'>('p2p');
  const [signalQuality, setSignalQuality] = useState<PeerSignalQuality | null>(null);
  const [localBattery, setLocalBattery] = useState<PeerBatteryState | null>(null);
  const [remoteBattery, setRemoteBattery] = useState<PeerBatteryState | null>(null);
  const localBatteryRef = useRef<PeerBatteryState | null>(null);
  const [idleCountdown, setIdleCountdown] = useState<number>(60);
  const [isTransferringActive, setIsTransferringActive] = useState(false);
  const peerRef = useRef<PeerConnection | null>(null);
  const receiversRef = useRef<Map<number, FileReceiver>>(new Map());

  // Subscribe to Web Battery API
  useEffect(() => {
    const unsub = subscribeLocalBattery((state) => {
      setLocalBattery(state);
      localBatteryRef.current = state;
      if (peerRef.current && peerConnected) {
        peerRef.current.sendMessage?.({ type: 'battery-status', payload: state }).catch(() => {});
      }
    });
    return () => unsub();
  }, [peerConnected]);

  // Periodic heartbeat sync of battery status during active connection
  useEffect(() => {
    if (!peerConnected) return;
    const interval = setInterval(() => {
      if (peerRef.current && localBatteryRef.current) {
        peerRef.current.sendMessage?.({ type: 'battery-status', payload: localBatteryRef.current }).catch(() => {});
      }
    }, 20000);
    return () => clearInterval(interval);
  }, [peerConnected]);

  const setupDataChannel = (peer: PeerConnection, channel: any, key?: string) => {
    const isHeartbeatType = (type?: string) =>
      type === 'ping' || type === 'pong' || type === 'battery-status' || type === 'disconnect';

    const sendMessage = async (message: any) => {
      if (!isHeartbeatType(message?.type)) {
        peer.resetActivity();
      }
      
      if (channel.readyState !== 'open') {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("Timeout waiting for data channel")), 10000);
          const check = () => {
            if (channel.readyState === 'open') {
              clearTimeout(timeout);
              resolve(null);
            } else if (channel.readyState === 'closed' || channel.readyState === 'closing') {
              clearTimeout(timeout);
              reject(new Error("Data channel closed"));
            } else {
              setTimeout(check, 500);
            }
          };
          check();
        });
      }

      if (key) {
        const encrypted = await encryptText(JSON.stringify(message), key);
        channel.send(JSON.stringify({ type: 'encrypted', payload: encrypted }));
      } else {
        channel.send(JSON.stringify(message));
      }
    };

    peer.sendMessage = sendMessage;

    channel.onmessage = async (event) => {
      if (typeof event.data === 'string') {
        try {
          let data = JSON.parse(event.data);
          
          if (data.type === 'ping') {
            if (data.sendTime) {
              peer.sendMessage?.({ type: 'pong', sendTime: data.sendTime }).catch(() => {});
            }
            return;
          }
          if (data.type === 'pong') {
            if (data.sendTime) {
              const rtt = Math.max(1, Date.now() - data.sendTime);
              peer.reportPingRtt(rtt);
            }
            return;
          }

          if (data.type === 'encrypted' && key) {
            try {
              const decrypted = await decryptText(data.payload, key);
              data = JSON.parse(decrypted);
            } catch (decryptErr) {
              console.error('Decryption failed - key mismatch:', decryptErr);
              toast.error('Invalid Secret Key! Please verify the Secret Key matches the sender.', {
                id: 'key-mismatch',
                duration: 5000,
              });
              return;
            }
          }

          if (data.type === 'battery-status' && data.payload) {
            setRemoteBattery(data.payload);
            return;
          }

          if (data.type === 'disconnect') {
            if (data.reason === 'inactivity') {
              peer.close();
              unregisterPeer(peer);
              setPeerConnected(false);
              setStatus('error');
              setConnectionDetail('Session disconnected due to inactivity.');
              toast.error('Session disconnected due to inactivity.', { id: 'idle-disconnect' });
              return;
            }
            handleManualDisconnect();
            return;
          }

          // Only real file/control messages reset the idle timer
          peer.resetActivity();

          if (data.type === 'metadata') {
            peer.setTransferring(true);
            const receiver = new FileReceiver(data, key);
            const dbId = uuidv4();
            
            await addHistoryRecord({
              id: dbId,
              fileName: data.name,
              fileSize: data.size,
              fileType: data.fileType || '',
              direction: 'received',
              status: 'failed', // Default to failed until complete
              timestamp: Date.now(),
            });
            
            receiver.onProgress = (p, s) => {
              peer.resetActivity();
              peer.setTransferring(true);
              setFiles(prev => prev.map(f => f.id === data.fileId ? { ...f, progress: p, speed: s } : f));
            };
            
            receiver.onComplete = (file) => {
              const url = URL.createObjectURL(file);
              setFiles(prev => prev.map(f => f.id === data.fileId ? { ...f, status: 'completed', progress: 100, speed: 0, url } : f));
              receiversRef.current.delete(data.fileId);
              if (receiversRef.current.size === 0) {
                peer.setTransferring(false);
              }
              
              updateHistoryRecord(dbId, { status: 'completed', blob: file });
              toast.success(`File received: ${file.name}`);
              
              // Auto download with path-traversal protection
              const sanitizedName = (file.name || 'received_file').replace(/[/\\?%*:|"<>]/g, '_');
              const a = document.createElement('a');
              a.href = url;
              a.download = sanitizedName;
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
            };

            receiver.onError = (err) => {
              console.error(err);
              setFiles(prev => prev.map(f => f.id === data.fileId ? { ...f, status: 'error' } : f));
              receiversRef.current.delete(data.fileId);
              if (receiversRef.current.size === 0) {
                peer.setTransferring(false);
              }
              updateHistoryRecord(dbId, { status: 'failed' });
              toast.error(`Error receiving file: ${data.name}. ${err}`);
            };

            receiversRef.current.set(data.fileId, receiver);
            
            setFiles(prev => [...prev, {
              id: data.fileId,
              dbId,
              name: data.name,
              size: data.size,
              type: data.fileType,
              progress: 0,
              speed: 0,
              status: 'transferring'
            }]);
          } else if (data.type === 'complete') {
            receiversRef.current.get(data.fileId)?.finish();
          } else if (data.type === 'cancel') {
            const receiver = receiversRef.current.get(data.fileId);
            if (receiver) {
              receiver.cancel();
              receiversRef.current.delete(data.fileId);
            }
            setFiles(prev => prev.map(f => {
              if (f.id === data.fileId) {
                if (f.dbId) updateHistoryRecord(f.dbId, { status: 'cancelled' });
                return { ...f, status: 'cancelled' };
              }
              return f;
            }));
          } else if (data.type === 'pause') {
            setFiles(prev => prev.map(f => f.id === data.fileId ? { ...f, status: 'paused', speed: 0 } : f));
          } else if (data.type === 'resume') {
            setFiles(prev => prev.map(f => f.id === data.fileId ? { ...f, status: 'transferring' } : f));
          }
        } catch (e) {
          console.error("Error parsing message", e);
        }
      } else if (event.data instanceof ArrayBuffer) {
        peer.resetActivity();
        const view = new DataView(event.data);
        const fileId = view.getUint32(0);
        const chunk = event.data.slice(4);
        receiversRef.current.get(fileId)?.receiveChunk(chunk);
      }
    };

    // Send initial battery status to sender once data channel is ready
    if (localBatteryRef.current) {
      sendMessage({ type: 'battery-status', payload: localBatteryRef.current }).catch(() => {});
    }
  };

  useEffect(() => {
    const handleOnlineStatus = () => setIsOnline(navigator.onLine);
    window.addEventListener('online', handleOnlineStatus);
    window.addEventListener('offline', handleOnlineStatus);
    return () => {
      window.removeEventListener('online', handleOnlineStatus);
      window.removeEventListener('offline', handleOnlineStatus);
    };
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const isHotspot = params.get('hotspot') === '1';
    const roomParam = params.get('room');
    const keyParam = params.get('key');

    if (isHotspot && roomParam) {
      if (!userToggledMode.current) {
        setIsManualMode(true);
      }
      registerReceiverHotspot(roomParam, keyParam || '');
      if (keyParam) {
        setManualKey(keyParam);
      }
    } else if (detectedSignal && !roomId && !userToggledMode.current) {
      // Automatically switch to offline mode initially if user hasn't explicitly chosen Online mode
      setIsManualMode(true);
    }
  }, [location.search, registerReceiverHotspot, detectedSignal, roomId]);

  useEffect(() => {
    setPeerConnectedStatus(peerConnected);
  }, [peerConnected, setPeerConnectedStatus]);

  useEffect(() => {
    if (!roomId) {
      setStatus('scanning');
      return;
    }

    // Check if user is attempting to connect to their own sender signal on the same device
    if (isSameDeviceSignal(roomId)) {
      setBlockedRoomId(roomId);
      setShowSameDeviceAlert(true);
      setStatus('error');
      setConnectionDetail('Cannot connect on the same device');
      toast.error('Cannot connect on the same device! Please connect from a different device.', {
        id: 'same-device-alert',
        duration: 5000,
        icon: '⚠️'
      });
      return;
    }

    let cancelled = false;
    let isCurrentlyConnected = false;
    let waitHintTimer: number | undefined;

    const initConnection = async () => {
      let rawHash = '';
      try {
        rawHash = decodeURIComponent(location.hash.slice(1));
      } catch {
        rawHash = location.hash.slice(1);
      }

      const key = (await normalizeEncryptionKey(rawHash || (roomId.length === 4 ? roomId : undefined))) || '';
      if (cancelled) return;
      setEncryptionKey(key);

      setStatus('connecting');
      setConnectionDetail('Connecting to signaling server...');
      const peer = new PeerConnection(roomId, false);
      peerRef.current = peer;

      waitHintTimer = window.setTimeout(() => {
        if (!cancelled && peerRef.current === peer && !isCurrentlyConnected) {
          setConnectionDetail(
            `Still waiting for sender in room #${roomId}. Make sure the sender has this code or signal open.`
          );
        }
      }, 15000);

      peer.onError = (msg) => {
        if (!cancelled) toast.error(msg);
      };

      peer.onStatusMessage = (msg) => {
        if (!cancelled) setConnectionDetail(msg);
      };

      peer.onManualSignal = (signal) => {
        if (!cancelled) {
          setLocalSdp(signal);
          setIsGatheringIce(false);
        }
      };

      peer.onTransportModeChange = (mode) => {
        if (!cancelled) setTransportMode(mode);
      };

      peer.onSignalQualityChange = (q) => {
        if (!cancelled) setSignalQuality(q);
      };

      peer.onInactivityTick = (rem, trans) => {
        if (!cancelled) {
          setIdleCountdown(rem);
          setIsTransferringActive(trans);
          updateTick(rem, trans);
        }
      };

      peer.onPeerLeft = () => {
        if (cancelled) return;
        isCurrentlyConnected = false;
        unregisterPeer(peer);
        if (waitHintTimer) {
          window.clearTimeout(waitHintTimer);
          waitHintTimer = undefined;
        }
        setPeerConnected(false);
        setStatus('error');
        setSignalQuality(null);
        setConnectionDetail('Sender disconnected.');
        toast.error('Sender disconnected.');
      };

      peer.onConnectionStateChange = (state) => {
        if (cancelled) return;
        console.log("Receive Peer State:", state);
        networkStatus.reportPeerStatus(state as any);
        if (state === 'connecting') {
          setConnectionDetail('Exchanging signals with sender...');
        } else if (state === 'connected') {
          isCurrentlyConnected = true;
          if (waitHintTimer) {
            window.clearTimeout(waitHintTimer);
            waitHintTimer = undefined;
          }
          setPeerConnected(true);
          setStatus('connected');
          setSignalQuality(peer.getSignalQuality());
          registerPeer(peer, 'receiver', () => handleManualDisconnect());
          toast.success('Connected to sender!', { id: 'peer-connected' });
        } else if (state === 'disconnected') {
          isCurrentlyConnected = false;
          unregisterPeer(peer);
          setConnectionDetail('Connection unstable, attempting to reconnect...');
          setSignalQuality(null);
        } else if (state === 'failed') {
          isCurrentlyConnected = false;
          unregisterPeer(peer);
          if (waitHintTimer) {
            window.clearTimeout(waitHintTimer);
            waitHintTimer = undefined;
          }
          setPeerConnected(false);
          setStatus('error');
          setSignalQuality(null);
        }
      };

      peer.onDataChannel = (channel) => {
        if (!cancelled) {
          setupDataChannel(peer, channel, key);
        }
      };

      peer.onDisconnect = (reason) => {
        if (cancelled) return;
        isCurrentlyConnected = false;
        unregisterPeer(peer);
        if (waitHintTimer) {
          window.clearTimeout(waitHintTimer);
          waitHintTimer = undefined;
        }
        setPeerConnected(false);
        setStatus('error');
        if (reason === 'inactivity') {
          setConnectionDetail('Session disconnected due to inactivity.');
          toast.error('Session disconnected due to inactivity.', { id: 'idle-disconnect' });
        } else {
          setConnectionDetail('Session disconnected.');
          toast.error('Session disconnected.');
        }
      };
    };

    initConnection();

    return () => {
      cancelled = true;
      if (waitHintTimer) {
        window.clearTimeout(waitHintTimer);
      }
      if (peerRef.current) {
        unregisterPeer(peerRef.current);
        peerRef.current.close();
        peerRef.current = null;
      }
      // Cleanup URLs
      setFiles(prev => {
        prev.forEach(f => {
          if (f.url) URL.revokeObjectURL(f.url);
        });
        return prev;
      });
    };
  }, [roomId, location.hash]);

  const startScanner = () => {
    setShowScanner(true);
    setTimeout(() => {
      const scanner = new Html5QrcodeScanner(
        "qr-reader",
        { fps: 10, qrbox: { width: 250, height: 250 } },
        /* verbose= */ false
      );
      scanner.render((decodedText) => {
        setRemoteSdp(decodedText);
        scanner.clear();
        setShowScanner(false);
        toast.success("Offer string scanned!");
        handleManualConnect(decodedText);
      }, (error) => {
        // console.warn(error);
      });
    }, 100);
  };

  const handleManualConnect = async (sdpOverride?: string) => {
    const sdpToUse = sdpOverride || remoteSdp;
    if (!sdpToUse) {
      toast.error("Please paste the connection string from the sender");
      return;
    }
    
    // If we haven't initialized the peer yet (because we are in 'scanning' state)
    if (!peerRef.current) {
      const dummyRoomId = "manual-" + Date.now();
      const peer = new PeerConnection(dummyRoomId, false, true);
      peerRef.current = peer;
      
      peer.onError = (msg) => toast.error(msg);
      peer.onManualSignal = (signal) => {
        setLocalSdp(signal);
        setIsGatheringIce(false);
      };
      
      peer.onConnectionStateChange = (state) => {
        console.log("Manual Receive Peer State:", state);
        if (state === 'connected') {
          setPeerConnected(true);
          setStatus('connected');
          registerPeer(peer, 'receiver', () => handleManualDisconnect());
          toast.success('Connected to sender!', { id: 'peer-connected' });
        } else if (state === 'failed') {
          unregisterPeer(peer);
          setStatus('error');
        }
      };

      const normalizedManualKey = await normalizeEncryptionKey(manualKey || undefined);

      peer.onDataChannel = (channel) => {
        setupDataChannel(peer, channel, normalizedManualKey);
      };

      peer.onInactivityTick = (rem, trans) => {
        setIdleCountdown(rem);
        setIsTransferringActive(trans);
        updateTick(rem, trans);
      };

      peer.onDisconnect = (reason) => {
        unregisterPeer(peer);
        setPeerConnected(false);
        setStatus('error');
        if (reason === 'inactivity') {
          setConnectionDetail('Session disconnected due to inactivity.');
          toast.error('Session disconnected due to inactivity.', { id: 'idle-disconnect' });
        } else {
          toast.error('Session disconnected.');
        }
      };
    }

    try {
      setIsGatheringIce(true);
      setStatus('connecting');
      setConnectionDetail('Processing sender string...');
      await peerRef.current?.setManualSignal(sdpToUse);
    } catch (e) {
      toast.error("Invalid connection string");
      setStatus('scanning');
    }
  };

  const handlePinChange = (index: number, value: string) => {
    if (!/^\d*$/.test(value)) return;
    
    const newPin = [...pin];
    newPin[index] = value.slice(-1); // Only keep the last digit
    setPin(newPin);

    // Auto-advance to next input
    if (value && index < 3) {
      pinRefs[index + 1].current?.focus();
    }
  };

  const handlePinKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !pin[index] && index > 0) {
      // Move to previous input on backspace if current is empty
      pinRefs[index - 1].current?.focus();
    } else if (e.key === 'Enter') {
      handlePinSubmit();
    }
  };

  const handlePinSubmit = () => {
    const fullPin = pin.join('');
    if (fullPin.length === 4) {
      navigate(`/receive/${fullPin}`);
    } else {
      toast.error('Please enter a 4-digit code.');
    }
  };

  const handleCancel = (id: number) => {
    const receiver = receiversRef.current.get(id);
    if (receiver) {
      receiver.cancel();
      receiversRef.current.delete(id);
      if (receiversRef.current.size === 0) {
        peerRef.current?.setTransferring(false);
      }
    }
    setFiles(prev => prev.map(f => f.id === id ? { ...f, status: 'cancelled' } : f));
    peerRef.current?.sendMessage?.({ type: 'cancel', fileId: id });
  };

  const handlePause = (id: number) => {
    setFiles(prev => prev.map(f => f.id === id ? { ...f, status: 'paused', speed: 0 } : f));
    peerRef.current?.sendMessage?.({ type: 'pause', fileId: id });
  };

  const handleResume = (id: number) => {
    setFiles(prev => prev.map(f => f.id === id ? { ...f, status: 'transferring' } : f));
    peerRef.current?.sendMessage?.({ type: 'resume', fileId: id });
  };

  const handleManualDisconnect = () => {
    if (peerRef.current && !isDisconnecting) {
      setIsDisconnecting(true);
      console.log("Initiating manual disconnect...");
      // Try to notify the other peer before closing
      peerRef.current.sendMessage?.({ type: 'disconnect' }).catch(() => {});
      setTimeout(() => {
        unregisterPeer(peerRef.current);
        peerRef.current?.close();
        setPeerConnected(false);
        setStatus('scanning');
        toast.success('Disconnected successfully');
        // Reload page to reset state completely
        window.location.href = '/receive';
      }, 200); // Slightly longer delay to ensure message is sent
    }
  };

  return (
    <motion.div 
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      className="max-w-4xl mx-auto p-4 sm:p-6"
    >
      <div className="text-center mb-8 sm:mb-12">
        <motion.div
          initial={{ scale: 0.9, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ delay: 0.1 }}
          className="inline-block p-4 bg-blue-100 dark:bg-blue-900/30 rounded-3xl mb-6 shadow-xl shadow-blue-500/10"
        >
          <Download className="w-10 h-10 text-blue-600 dark:text-blue-400" />
        </motion.div>
        <h1 className="text-4xl sm:text-6xl font-black text-gray-900 dark:text-white mb-6 tracking-tighter">Receive Files</h1>
        <p className="text-gray-600 dark:text-gray-400 mb-8 max-w-md mx-auto leading-relaxed font-medium text-lg">Securely receive files directly from another device using peer-to-peer technology.</p>
        
        <div className="flex flex-wrap justify-center gap-3">
          <div className="inline-flex items-center space-x-1.5 bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400 px-3 py-1.5 rounded-full text-xs font-semibold border border-green-200 dark:border-green-800/30">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>End-to-End Encrypted</span>
          </div>
          <div className={`inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border ${isOnline ? 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-400 border-blue-200 dark:border-blue-800/30' : 'bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800/30'}`}>
            {isOnline ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            <span>{isOnline ? 'Online Mode Available' : 'Offline Mode Only'}</span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        <div className="lg:col-span-12">
          <div className="glass rounded-3xl shadow-xl border border-white/20 dark:border-gray-700/30 overflow-hidden">
            <AnimatePresence mode="wait">
              {status === 'scanning' && (
                <motion.div 
                  key="scanning"
                  initial={{ opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -20 }}
                  className="p-6 sm:p-10"
                >
                  <div className="flex flex-col items-center justify-center space-y-8">
                    <div className="text-center mb-10">
                      <h2 className="text-3xl font-black text-gray-900 dark:text-white mb-3 tracking-tight">Connect to Sender</h2>
                      <p className="text-gray-600 dark:text-gray-400 font-medium">Choose a connection method to start receiving files</p>
                    </div>

                    <div className="inline-flex p-1.5 bg-gray-100/50 dark:bg-gray-900/50 rounded-[1.5rem] border border-gray-200/50 dark:border-gray-700/50 w-full mb-10">
                      <button
                        onClick={() => {
                          userToggledMode.current = true;
                          setIsManualMode(false);
                        }}
                        className={`flex-1 py-3.5 rounded-2xl text-sm font-black transition-all duration-300 ${!isManualMode ? 'bg-white dark:bg-gray-700 shadow-xl text-blue-600 dark:text-blue-400' : 'text-gray-600 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'}`}
                      >
                        Online Mode
                      </button>
                      <button
                        onClick={() => {
                          userToggledMode.current = true;
                          setIsManualMode(true);
                        }}
                        className={`flex-1 py-3.5 rounded-2xl text-sm font-black transition-all duration-300 ${isManualMode ? 'bg-white dark:bg-gray-700 shadow-xl text-blue-600 dark:text-blue-400' : 'text-gray-600 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'}`}
                      >
                        Offline Mode
                      </button>
                    </div>

                    <AnimatePresence mode="wait">
                      {!isManualMode ? (
                        <motion.div 
                          key="online"
                          initial={{ opacity: 0, y: 10 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -10 }}
                          transition={{ duration: 0.2 }}
                          className="w-full max-w-lg space-y-8"
                        >
                          {!isOnline && (
                            <div className="p-4 bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400 text-xs rounded-2xl border border-amber-200 dark:border-amber-800/30 flex items-center space-x-3">
                              <AlertCircle className="w-5 h-5 flex-shrink-0" />
                              <span>You are currently offline. Please switch to "Offline" mode or check your internet connection.</span>
                            </div>
                          )}
                          
                          <div className="space-y-4">
                            <label className="block text-center text-sm font-semibold text-gray-600 dark:text-gray-400 uppercase tracking-widest">Enter 4-Digit Code</label>
                            <div className="flex justify-center space-x-3 sm:space-x-4">
                              {pin.map((digit, index) => (
                                <input
                                  key={index}
                                  ref={pinRefs[index]}
                                  type="text"
                                  inputMode="numeric"
                                  pattern="\d*"
                                  maxLength={1}
                                  value={digit}
                                  onChange={(e) => handlePinChange(index, e.target.value)}
                                  onKeyDown={(e) => handlePinKeyDown(index, e)}
                                  className="w-14 h-20 sm:w-16 sm:h-24 text-center text-3xl sm:text-4xl font-bold bg-white dark:bg-gray-900 border-2 border-gray-200 dark:border-gray-700 rounded-2xl focus:border-blue-500 focus:ring-4 focus:ring-blue-500/10 outline-none transition-all text-gray-900 dark:text-white shadow-sm"
                                />
                              ))}
                            </div>
                          </div>

                          <motion.button
                            whileHover={{ scale: 1.02 }}
                            whileTap={{ scale: 0.98 }}
                            onClick={handlePinSubmit}
                            disabled={pin.join('').length !== 4 || !isOnline}
                            className="w-full py-5 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 disabled:from-gray-400 disabled:to-gray-500 dark:disabled:from-gray-800 dark:disabled:to-gray-900 text-white font-bold rounded-2xl transition-all shadow-xl shadow-blue-500/25 text-lg flex items-center justify-center space-x-2"
                          >
                            <span>Connect to Sender</span>
                          </motion.button>
                        </motion.div>
                      ) : (
                        <motion.div 
                          key="manual"
                          initial={{ opacity: 0, y: 10 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -10 }}
                          transition={{ duration: 0.2 }}
                          className="w-full max-w-lg space-y-8"
                        >
                        <div className="space-y-6">
                          {/* Secret Key Input - Strictly Required */}
                          <div className="bg-gray-50/50 dark:bg-gray-900/30 p-5 sm:p-6 rounded-2xl border border-blue-200 dark:border-blue-900/40">
                            <div className="flex items-center justify-between mb-2">
                              <label className="block text-xs font-bold text-gray-700 dark:text-gray-300 uppercase tracking-widest">
                                Secret Key <span className="text-rose-500 font-bold">*Required</span>
                              </label>
                              <span className="text-[11px] font-semibold text-blue-500">From sender</span>
                            </div>
                            <div className="relative">
                              <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-blue-500" />
                              <input
                                type="text"
                                value={manualKey}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setManualKey(val);
                                  try {
                                    sessionStorage.setItem('fs_receiver_manual_key', val);
                                  } catch {}
                                }}
                                placeholder="Enter sender's Secret Key"
                                className="w-full pl-10 pr-4 py-3 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none transition-all text-sm font-mono font-bold"
                              />
                            </div>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-2">
                              Enter the secret key given by the sender to authorize connection and decrypt files.
                            </p>
                          </div>

                          {/* Modern Hotspot / Offline Signal Direct Receiver Card */}
                          {(() => {
                            const activeSignal = detectedSignal || (hotspotRoomId ? { roomId: hotspotRoomId, ssid: `FastShare-Direct-${hotspotRoomId}` } : null);
                            const currentTarget = activeSignal?.roomId || offlineRoomInput.trim();
                            const isOwnSignal = currentTarget ? isSameDeviceSignal(currentTarget) : false;

                            const handleConnectOfflineSignal = () => {
                              if (!manualKey.trim()) {
                                toast.error('Secret Key is required! Please enter the Secret Key from the sender.');
                                return;
                              }
                              const target = activeSignal?.roomId || offlineRoomInput.trim();
                              if (!target) {
                                toast.error('No sender signal found. Please ensure you joined the sender hotspot or enter room code.');
                                return;
                              }

                              // Alert and block if trying to connect on the same device where signal is active
                              if (isSameDeviceSignal(target)) {
                                setBlockedRoomId(target);
                                setShowSameDeviceAlert(true);
                                toast.error('Cannot connect on the same device! Please connect from a different device.', {
                                  id: 'same-device-alert',
                                  duration: 5000,
                                  icon: '⚠️',
                                });
                                return;
                              }

                              navigate(`/receive/${target}#${encodeURIComponent(manualKey.trim())}`);
                            };

                            return (
                              <div className="p-4 sm:p-6 bg-gradient-to-br from-blue-950/50 via-slate-900/80 to-indigo-950/50 rounded-3xl border-2 border-blue-500/40 shadow-2xl shadow-blue-950/50 space-y-4">
                                <div className="flex items-center space-x-3 min-w-0">
                                  <div className="relative flex items-center justify-center flex-shrink-0">
                                    <span className="animate-ping absolute inline-flex h-8 w-8 rounded-full bg-blue-400 opacity-40" />
                                    <div className="relative w-10 h-10 rounded-2xl bg-blue-500/20 text-blue-400 flex items-center justify-center border border-blue-500/40">
                                      <Radio className="w-5 h-5 animate-pulse" />
                                    </div>
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                      <h4 className="text-xs sm:text-sm font-black text-white uppercase tracking-wider truncate">
                                        {activeSignal ? 'Hotspot Signal Detected' : 'Listening for Hotspot Signal'}
                                      </h4>
                                      <span className="px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300 text-[10px] font-bold border border-blue-500/40 animate-pulse flex-shrink-0">
                                        {activeSignal ? 'ONLINE' : 'SCANNING'}
                                      </span>
                                    </div>
                                    <p className="text-xs text-blue-200/80 font-mono mt-0.5 truncate">
                                      {activeSignal ? `Network: ${activeSignal.ssid}` : 'Connect to sender Hotspot Wi-Fi'}
                                    </p>
                                  </div>
                                </div>

                                {isOwnSignal && (
                                  <div className="p-3.5 bg-amber-500/15 border border-amber-500/40 rounded-2xl text-amber-200 text-xs flex items-start space-x-2.5 text-left">
                                    <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                                    <div className="space-y-0.5">
                                      <p className="font-bold text-amber-300">This is this device's own signal (Same Device)</p>
                                      <p className="text-[11px] text-gray-300 leading-relaxed">
                                        Hotspot signal was activated from this device. You cannot connect to yourself—please use a different device to receive files.
                                      </p>
                                    </div>
                                  </div>
                                )}

                                {activeSignal ? (
                                  <div className="p-3.5 bg-blue-950/60 rounded-xl border border-blue-500/30 text-xs text-blue-200 space-y-1.5">
                                    <div className="flex items-center justify-between">
                                      <span className="text-gray-300 font-medium">Auto-detected Room:</span>
                                      <span className="font-mono font-bold text-white bg-blue-900/70 px-2 py-0.5 rounded-md border border-blue-500/40">
                                        #{activeSignal.roomId}
                                      </span>
                                    </div>
                                    <p className="text-[11px] text-gray-300 leading-relaxed">
                                      Signal detected automatically on your hotspot network. No scanning or URL needed!
                                    </p>
                                  </div>
                                ) : (
                                  <div className="space-y-1.5">
                                    <label className="block text-[11px] sm:text-xs font-bold text-gray-300 uppercase tracking-widest">
                                      Sender Room ID (Optional if auto-detected)
                                    </label>
                                    <input
                                      type="text"
                                      value={offlineRoomInput}
                                      onChange={(e) => setOfflineRoomInput(e.target.value)}
                                      placeholder="Enter 4-digit room code if not auto-detected"
                                      className="w-full h-11 px-3.5 sm:px-4 py-2.5 bg-slate-950/80 border border-blue-500/40 rounded-xl text-sm font-mono text-white placeholder-gray-500 focus:ring-2 focus:ring-blue-500 outline-none transition-all"
                                    />
                                  </div>
                                )}

                                <motion.button
                                  id="connect-offline-signal-btn"
                                  whileHover={manualKey.trim() ? { scale: 1.01 } : {}}
                                  whileTap={manualKey.trim() ? { scale: 0.98 } : {}}
                                  onClick={handleConnectOfflineSignal}
                                  disabled={!manualKey.trim()}
                                  className={`w-full py-4 text-white rounded-2xl text-sm font-black transition-all flex items-center justify-center space-x-2 ${
                                    manualKey.trim()
                                      ? 'bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 shadow-xl shadow-blue-600/30 active:scale-95 cursor-pointer'
                                      : 'bg-gray-400 dark:bg-gray-800 cursor-not-allowed opacity-60'
                                  }`}
                                >
                                  <Wifi className="w-4 h-4" />
                                  <span>Connect to Sender Signal</span>
                                </motion.button>
                              </div>
                            );
                          })()}
                        </div>
                      </motion.div>
                    )}
                    </AnimatePresence>
                  </div>
                </motion.div>
              )}

              {status === 'connecting' && (
                <motion.div 
                  key="connecting"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="p-12 sm:p-20 text-center"
                >
                  <div className="relative w-24 h-24 mx-auto mb-8">
                    <div className="absolute inset-0 border-4 border-blue-500/20 rounded-full"></div>
                    <div className="absolute inset-0 border-4 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
                    <div className="absolute inset-0 flex items-center justify-center">
                      <RefreshCw className="w-8 h-8 text-blue-600 animate-pulse" />
                    </div>
                  </div>
                  <h2 className="text-2xl font-bold text-gray-900 dark:text-white mb-3">Connecting to Peer</h2>
                  <p className="text-gray-600 dark:text-gray-400 max-w-sm mx-auto mb-8">{connectionDetail}</p>
                  <button
                    onClick={() => {
                      if (peerRef.current) {
                        peerRef.current.close();
                        peerRef.current = null;
                      }
                      setPeerConnected(false);
                      setStatus('scanning');
                      navigate('/receive');
                    }}
                    className="inline-flex items-center space-x-2 px-6 py-2.5 bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-xl text-sm font-semibold transition-all border border-gray-200 dark:border-gray-700"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>Cancel &amp; Go Back</span>
                  </button>
                </motion.div>
              )}

              {status === 'connected' && (
                <motion.div 
                  key="connected"
                  initial={{ opacity: 0, scale: 0.98 }}
                  animate={{ opacity: 1, scale: 1 }}
                  className="p-6 sm:p-8"
                >
                  <div className="flex flex-col sm:flex-row justify-between items-center gap-4 mb-8 pb-6 border-b border-gray-100 dark:border-gray-700">
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="flex flex-wrap items-center space-x-3 bg-green-50 dark:bg-green-900/20 px-4 py-2 rounded-2xl border border-green-100 dark:border-green-800/30">
                        <div className="relative">
                          <div className="w-3 h-3 rounded-full bg-green-500"></div>
                          <div className="absolute inset-0 w-3 h-3 rounded-full bg-green-500 animate-ping"></div>
                        </div>
                        <span className="text-sm font-bold text-green-700 dark:text-green-400">
                          Connected to Sender
                        </span>
                        <span className="text-xs px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 font-semibold">
                          {transportMode === 'p2p' ? 'Direct P2P' : 'Hotspot/Relay'}
                        </span>
                        <SignalStrengthIndicator
                          quality={signalQuality}
                          isTransferring={isTransferringActive}
                          variant="compact"
                        />
                        <PeerBatteryIndicator
                          className="mt-px"
                          localBattery={localBattery}
                          remoteBattery={remoteBattery}
                          isTransferring={isTransferringActive}
                          variant="compact"
                        />
                      </div>

                      <div className="flex items-center space-x-2 text-xs font-medium text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-800/40 px-3.5 py-2 rounded-xl border border-gray-200/50 dark:border-gray-700/50">
                        <Clock className="w-3.5 h-3.5 text-blue-500" />
                        <span>
                          {globalIsTransferring || isTransferringActive
                            ? 'Receiving files (Active)'
                            : idleLimitSeconds <= 0
                            ? 'Auto-disconnect: Off'
                            : `Auto-disconnect if idle: ${globalIdleCountdown}s`}
                        </span>
                      </div>
                    </div>

                    <motion.button
                      whileHover={{ scale: 1.02 }}
                      whileTap={{ scale: 0.98 }}
                      onClick={handleManualDisconnect}
                      className="w-full sm:w-auto px-6 py-2.5 bg-red-50 hover:bg-red-100 dark:bg-red-900/20 dark:hover:bg-red-900/40 text-red-600 dark:text-red-400 rounded-xl text-sm font-bold transition-all border border-red-100 dark:border-red-800/30"
                    >
                      Disconnect
                    </motion.button>
                  </div>

                  {/* Low battery warning banner during active reception */}
                  <LowBatteryAlertBanner
                    localBattery={localBattery}
                    remoteBattery={remoteBattery}
                    isTransferring={isTransferringActive}
                  />

                  {files.length === 0 ? (
                    <motion.div 
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="text-center py-16 sm:py-24"
                    >
                      <div className="w-20 h-20 bg-blue-50 dark:bg-blue-900/20 rounded-3xl flex items-center justify-center mx-auto mb-6">
                        <Download className="w-10 h-10 text-blue-500 animate-bounce" />
                      </div>
                      <h2 className="text-2xl font-bold text-gray-900 dark:text-white mb-2">Ready to Receive</h2>
                      <p className="text-gray-600 dark:text-gray-400 max-w-xs mx-auto">The connection is established. Waiting for the sender to pick files...</p>
                    </motion.div>
                  ) : (
                    <div className="animate-in fade-in duration-500 space-y-6">
                      <FileQueue 
                        files={files} 
                        onCancel={handleCancel}
                        onPause={handlePause}
                        onResume={handleResume}
                        signalQuality={signalQuality}
                        isTransferring={isTransferringActive}
                        localBattery={localBattery}
                        remoteBattery={remoteBattery}
                      />

                      {/* D3 Transfer Rate Chart */}
                      <div className="pt-2">
                        <TransferRateChart compact={true} />
                      </div>
                    </div>
                  )}
                </motion.div>
              )}

              {status === 'error' && (
                <motion.div 
                  key="error"
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  className="p-12 sm:p-20 text-center"
                >
                  <div className="w-20 h-20 bg-red-50 dark:bg-red-900/20 rounded-3xl flex items-center justify-center mx-auto mb-6">
                    <AlertCircle className="w-10 h-10 text-red-500" />
                  </div>
                  <h2 className="text-2xl font-bold text-red-900 dark:text-red-100 mb-3">Connection Lost</h2>
                  <p className="text-red-700/70 dark:text-red-300/70 mb-8 max-w-sm mx-auto">
                    {connectionDetail || 'The secure link between devices was interrupted. Please try connecting again.'}
                  </p>
                  <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
                    <motion.button
                      whileHover={{ scale: 1.02 }}
                      whileTap={{ scale: 0.98 }}
                      onClick={() => {
                        window.location.reload();
                      }}
                      className="w-full sm:w-auto px-8 py-3.5 bg-gray-900 dark:bg-white text-white dark:text-gray-900 rounded-2xl font-bold transition-all shadow-xl shadow-gray-900/10 dark:shadow-white/10"
                    >
                      Try Reconnecting
                    </motion.button>
                    <motion.button
                      whileHover={{ scale: 1.02 }}
                      whileTap={{ scale: 0.98 }}
                      onClick={() => {
                        if (peerRef.current) {
                          peerRef.current.close();
                          peerRef.current = null;
                        }
                        setPeerConnected(false);
                        setStatus('scanning');
                        navigate('/receive');
                      }}
                      className="w-full sm:w-auto inline-flex items-center justify-center space-x-2 px-8 py-3.5 bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-2xl font-bold transition-all border border-gray-200 dark:border-gray-700"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>Go Back</span>
                    </motion.button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>

      {/* Alert modal when user tries to connect on the same device in offline mode */}
      <SameDeviceAlertModal
        isOpen={showSameDeviceAlert}
        onClose={() => setShowSameDeviceAlert(false)}
        roomId={blockedRoomId || detectedSignal?.roomId || hotspotRoomId}
        onStopSignal={stopHotspot}
      />
    </motion.div>
  );
}
