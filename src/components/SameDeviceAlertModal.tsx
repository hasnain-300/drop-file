import React from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { AlertTriangle, Smartphone, ArrowRight, X, Power, ShieldAlert } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

interface SameDeviceAlertModalProps {
  isOpen: boolean;
  onClose: () => void;
  roomId?: string;
  onStopSignal?: () => void;
}

export const SameDeviceAlertModal: React.FC<SameDeviceAlertModalProps> = ({
  isOpen,
  onClose,
  roomId,
  onStopSignal,
}) => {
  const navigate = useNavigate();

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-[140] flex items-center justify-center p-4 sm:p-6 overflow-y-auto no-scrollbar">
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/80 backdrop-blur-md"
          />

          {/* Modal Container */}
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 15 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 15 }}
            transition={{ duration: 0.2, ease: 'easeOut' }}
            className="relative w-full max-w-lg my-auto bg-slate-900 border-2 border-amber-500/40 rounded-3xl p-6 sm:p-7 shadow-2xl z-[141] text-left text-white overflow-hidden"
          >
            {/* Ambient Background Glow */}
            <div className="absolute -top-24 -right-24 w-48 h-48 bg-amber-500/15 rounded-full blur-3xl pointer-events-none" />
            <div className="absolute -bottom-24 -left-24 w-48 h-48 bg-blue-500/10 rounded-full blur-3xl pointer-events-none" />

            {/* Header */}
            <div className="flex items-start justify-between pb-4 mb-4 border-b border-gray-800 relative z-10">
              <div className="flex items-center space-x-3.5">
                <div className="relative flex items-center justify-center flex-shrink-0">
                  <span className="animate-ping absolute inline-flex h-11 w-11 rounded-2xl bg-amber-500 opacity-30" />
                  <div className="relative w-12 h-12 rounded-2xl bg-amber-500/20 text-amber-400 flex items-center justify-center border border-amber-500/40 shadow-inner">
                    <ShieldAlert className="w-6 h-6 animate-pulse" />
                  </div>
                </div>
                <div>
                  <div className="flex items-center space-x-2">
                    <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[10px] font-bold border border-amber-500/40 uppercase tracking-wider">
                      Offline Mode Alert
                    </span>
                    {roomId && (
                      <span className="text-[11px] font-mono text-gray-400">
                        Room #{roomId}
                      </span>
                    )}
                  </div>
                  <h3 className="text-base sm:text-lg font-black text-white tracking-tight mt-0.5">
                    Cannot Connect on Same Device
                  </h3>
                  <p className="text-[11px] sm:text-xs text-amber-300/80 font-medium">
                    Sender and receiver must be on two separate devices
                  </p>
                </div>
              </div>

              <button
                onClick={onClose}
                className="p-1.5 rounded-xl text-gray-400 hover:text-white hover:bg-gray-800 transition-colors flex-shrink-0"
                title="Close modal"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Main Explanation Content */}
            <div className="space-y-4 relative z-10">
              <div className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/25 text-amber-100 text-xs sm:text-sm leading-relaxed">
                <p className="font-semibold text-amber-200 mb-1 flex items-center space-x-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0" />
                  <span>Hotspot signal was started on this device!</span>
                </p>
                <p className="text-[12px] sm:text-xs text-gray-300 opacity-90 leading-relaxed">
                  A device cannot pair or transfer files with itself. Offline file sharing requires connecting from a second device that has joined your hotspot network.
                </p>
              </div>

              {/* Instructions Step Box */}
              <div className="p-4 rounded-2xl bg-slate-950/70 border border-blue-500/20 space-y-3">
                <div className="flex items-center space-x-2 text-xs font-bold text-blue-400 uppercase tracking-wider">
                  <Smartphone className="w-4 h-4" />
                  <span>How to receive files:</span>
                </div>

                <div className="space-y-2.5 text-xs text-gray-300">
                  <div className="flex items-start space-x-2.5">
                    <span className="w-5 h-5 rounded-full bg-blue-600/30 text-blue-300 border border-blue-500/40 flex items-center justify-center font-bold text-[11px] flex-shrink-0 mt-0.5">
                      1
                    </span>
                    <p className="leading-relaxed">
                      Connect your <strong>other phone or computer</strong> to this device's Hotspot Wi-Fi network.
                    </p>
                  </div>

                  <div className="flex items-start space-x-2.5">
                    <span className="w-5 h-5 rounded-full bg-blue-600/30 text-blue-300 border border-blue-500/40 flex items-center justify-center font-bold text-[11px] flex-shrink-0 mt-0.5">
                      2
                    </span>
                    <p className="leading-relaxed">
                      Open Fast Share in the browser on that other device and choose <strong>Receive Files</strong> (Offline Mode).
                    </p>
                  </div>

                  <div className="flex items-start space-x-2.5">
                    <span className="w-5 h-5 rounded-full bg-blue-600/30 text-blue-300 border border-blue-500/40 flex items-center justify-center font-bold text-[11px] flex-shrink-0 mt-0.5">
                      3
                    </span>
                    <p className="leading-relaxed">
                      Enter the <strong>Secret Key</strong> displayed on this sender device and tap Connect.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Actions */}
            <div className="mt-5 pt-4 border-t border-gray-800/80 flex flex-col sm:flex-row gap-2.5 sm:justify-end relative z-10">
              {onStopSignal && (
                <button
                  type="button"
                  onClick={() => {
                    onStopSignal();
                    onClose();
                  }}
                  className="w-full sm:w-auto px-4 py-2.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 hover:text-white text-xs font-bold transition-all border border-rose-500/30 flex items-center justify-center space-x-1.5"
                >
                  <Power className="w-3.5 h-3.5" />
                  <span>Turn Off Signal</span>
                </button>
              )}

              <button
                type="button"
                onClick={onClose}
                className="w-full sm:w-auto px-4 py-2.5 rounded-xl bg-gray-800 hover:bg-gray-700 text-gray-200 hover:text-white text-xs font-bold transition-all border border-gray-700"
              >
                Got It
              </button>

              <button
                type="button"
                onClick={() => {
                  onClose();
                  navigate('/send?mode=offline');
                }}
                className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white text-xs font-bold transition-all shadow-lg shadow-blue-600/30 flex items-center justify-center space-x-1.5"
              >
                <span>Return to Sender</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body
  );
};
