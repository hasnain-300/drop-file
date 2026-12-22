import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { Clock, RotateCcw, X, Power, ShieldAlert, CheckCircle2 } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import toast from 'react-hot-toast';
import { useIdleTimer, formatIdleDuration } from '../context/IdleTimerContext';

interface IdleTimerBadgeProps {
  variant?: 'navbar' | 'floating';
}

const TIMEOUT_OPTIONS = [
  { seconds: 30, label: '30s' },
  { seconds: 60, label: '60s' },
  { seconds: 120, label: '2m' },
  { seconds: 300, label: '5m' },
  { seconds: 0, label: 'Off' },
];

export const IdleTimerBadge: React.FC<IdleTimerBadgeProps> = ({ variant = 'navbar' }) => {
  const {
    isConnected,
    role,
    idleLimitSeconds,
    remainingSeconds,
    isTransferring,
    setIdleLimitSeconds,
    resetIdleTimer,
    disconnectNow,
  } = useIdleTimer();
  const [isOpen, setIsOpen] = useState(false);

  const isDisabled = idleLimitSeconds <= 0;
  const isCritical = isConnected && !isTransferring && !isDisabled && remainingSeconds <= 10;
  const isWarning = isConnected && !isTransferring && !isDisabled && remainingSeconds > 10 && remainingSeconds <= 20;

  const badgeColors = isTransferring && isConnected
    ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30 hover:bg-emerald-500/20'
    : isCritical
    ? 'bg-rose-500/15 text-rose-400 border-rose-500/40 hover:bg-rose-500/25 animate-pulse'
    : isWarning
    ? 'bg-amber-500/15 text-amber-400 border-amber-500/35 hover:bg-amber-500/25'
    : isConnected
    ? 'bg-blue-500/10 text-blue-300 border-blue-500/25 hover:bg-blue-500/20'
    : 'bg-gray-800/70 text-gray-300 border-gray-700/70 hover:bg-gray-800';

  const labelText = isConnected
    ? isTransferring
      ? 'Active Transfer'
      : isDisabled
      ? 'Idle: Off'
      : variant === 'navbar'
      ? `Idle: ${remainingSeconds}s`
      : `Idle: ${remainingSeconds}s`
    : isDisabled
    ? 'Idle: Off'
    : `Idle: ${formatIdleDuration(idleLimitSeconds)}`;

  const progressPercent = isDisabled
    ? 100
    : isConnected
    ? isTransferring
      ? 100
      : Math.max(0, Math.min(100, (remainingSeconds / idleLimitSeconds) * 100))
    : 100;

  const handleSelectTimeout = (seconds: number) => {
    setIdleLimitSeconds(seconds);
    if (seconds === 0) {
      toast('Auto-disconnect turned off', { id: 'idle-setting' });
    } else {
      toast.success(`Auto-disconnect set to ${formatIdleDuration(seconds)} idle`, { id: 'idle-setting' });
    }
  };

  const handleReset = () => {
    resetIdleTimer();
    toast.success('Idle timer reset', { id: 'idle-reset', duration: 2000 });
  };

  return (
    <>
      <motion.button
        whileHover={{ scale: 1.04 }}
        whileTap={{ scale: 0.95 }}
        onClick={() => setIsOpen(true)}
        className={`flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-bold transition-all border shadow-sm backdrop-blur-md ${badgeColors}`}
        title={
          isConnected
            ? isTransferring
              ? 'Transfer active - auto-disconnect paused'
              : isDisabled
              ? 'Auto-disconnect is disabled'
              : `Auto-disconnect if idle: ${remainingSeconds}s`
            : `Auto-disconnect if idle (${formatIdleDuration(idleLimitSeconds)})`
        }
        aria-label="Auto-disconnect Idle Timer"
      >
        <Clock className={`w-3.5 h-3.5 flex-shrink-0 ${isCritical ? 'animate-spin' : ''}`} />
        <span className="font-mono whitespace-nowrap">{labelText}</span>
      </motion.button>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {isOpen && (
              <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  onClick={() => setIsOpen(false)}
                  className="fixed inset-0 bg-black/75 backdrop-blur-md"
                />

                <motion.div
                  initial={{ opacity: 0, scale: 0.95, y: 12 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.95, y: 12 }}
                  transition={{ duration: 0.18, ease: 'easeOut' }}
                  className="relative w-full max-w-md bg-gray-900 border border-gray-700/80 rounded-3xl p-6 shadow-2xl z-[101] text-left"
                >
                  <div className="flex items-center justify-between pb-4 mb-5 border-b border-gray-800">
                    <div className="flex items-center space-x-3">
                      <div
                        className={`p-2.5 rounded-2xl border ${
                          isCritical
                            ? 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                            : isWarning
                            ? 'bg-amber-500/15 text-amber-400 border-amber-500/30'
                            : isConnected
                            ? 'bg-blue-500/15 text-blue-400 border-blue-500/30'
                            : 'bg-gray-800 text-gray-300 border-gray-700'
                        }`}
                      >
                        <Clock className="w-5 h-5" />
                      </div>
                      <div>
                        <h3 className="text-base sm:text-lg font-black text-white tracking-tight">
                          Auto-Disconnect Timer
                        </h3>
                        <p className="text-xs text-gray-400">
                          Protects idle peer connections automatically
                        </p>
                      </div>
                    </div>

                    <button
                      onClick={() => setIsOpen(false)}
                      className="p-2 text-gray-400 hover:text-white rounded-xl hover:bg-gray-800 transition-colors"
                      aria-label="Close idle timer dialog"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  {/* Live Status Card */}
                  <div className="p-4 rounded-2xl bg-gray-950/70 border border-gray-800 mb-5 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-gray-400 uppercase tracking-wider">
                        Status
                      </span>
                      <span
                        className={`inline-flex items-center space-x-1.5 text-xs font-bold px-2.5 py-0.5 rounded-full border ${
                          isConnected
                            ? isTransferring
                              ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                              : isCritical
                              ? 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                              : 'bg-blue-500/15 text-blue-300 border-blue-500/30'
                            : 'bg-gray-800 text-gray-400 border-gray-700'
                        }`}
                      >
                        {isConnected ? (
                          isTransferring ? (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>Paused (Transferring)</span>
                            </>
                          ) : (
                            <>
                              <ShieldAlert className="w-3.5 h-3.5" />
                              <span>Active ({role === 'sender' ? 'Sender' : 'Receiver'})</span>
                            </>
                          )
                        ) : (
                          <span>Waiting for Connection</span>
                        )}
                      </span>
                    </div>

                    <div className="flex items-baseline justify-between">
                      <span className="text-xs text-gray-400">
                        {isConnected
                          ? isDisabled
                            ? 'Timer disabled for this session'
                            : isTransferring
                            ? 'Resumes automatically after transfer completes'
                            : 'Time remaining before disconnect'
                          : 'Starts counting once a peer connects'}
                      </span>
                      <span className="text-2xl font-mono font-black text-white">
                        {isDisabled
                          ? 'Off'
                          : isConnected
                          ? isTransferring
                            ? '—'
                            : `${remainingSeconds}s`
                          : formatIdleDuration(idleLimitSeconds)}
                      </span>
                    </div>

                    <div className="w-full h-2 rounded-full bg-gray-800 overflow-hidden">
                      <div
                        className={`h-full transition-all duration-500 ${
                          isTransferring && isConnected
                            ? 'bg-emerald-500'
                            : isCritical
                            ? 'bg-rose-500'
                            : isWarning
                            ? 'bg-amber-500'
                            : 'bg-blue-500'
                        }`}
                        style={{ width: `${progressPercent}%` }}
                      />
                    </div>
                  </div>

                  {/* Timeout Selector */}
                  <div className="mb-5">
                    <label className="block text-xs font-bold text-gray-400 uppercase tracking-wider mb-2.5">
                      Disconnect After Idle
                    </label>
                    <div className="grid grid-cols-5 gap-2">
                      {TIMEOUT_OPTIONS.map((opt) => {
                        const selected = idleLimitSeconds === opt.seconds;
                        return (
                          <button
                            key={opt.seconds}
                            onClick={() => handleSelectTimeout(opt.seconds)}
                            className={`py-2.5 rounded-xl text-xs font-bold transition-all border ${
                              selected
                                ? 'bg-blue-600 text-white border-blue-500 shadow-lg shadow-blue-600/25'
                                : 'bg-gray-800/70 text-gray-300 border-gray-700 hover:bg-gray-800 hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Session Actions when connected */}
                  {isConnected ? (
                    <div className="grid grid-cols-2 gap-3">
                      <button
                        onClick={handleReset}
                        disabled={isDisabled || isTransferring}
                        className="py-3 px-4 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:bg-gray-800 disabled:text-gray-500 text-white text-xs font-bold flex items-center justify-center space-x-2 transition-all"
                      >
                        <RotateCcw className="w-4 h-4" />
                        <span>Reset Timer</span>
                      </button>
                      <button
                        onClick={() => {
                          setIsOpen(false);
                          disconnectNow();
                        }}
                        className="py-3 px-4 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-400 border border-rose-500/30 text-xs font-bold flex items-center justify-center space-x-2 transition-all"
                      >
                        <Power className="w-4 h-4" />
                        <span>Disconnect</span>
                      </button>
                    </div>
                  ) : (
                    <p className="text-[11px] text-gray-400 text-center leading-relaxed">
                    </p>
                  )}
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </>
  );
};
