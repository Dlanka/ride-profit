import { useState, useEffect, useRef, useMemo } from 'react';
import {
  Play, Pause, Square, RotateCcw, ArrowLeft, Clock,
  Fuel, Wrench, CheckCircle2, AlertTriangle,
  BookmarkCheck, Sparkles, Maximize2, Sun, X
} from 'lucide-react';
import {
  calcHaversineDistanceKm, calcMeterFare, calcFuelCostPerKm,
  calcHireProfit, formatLKR, getTodayKey, registerDateInIndex,
  HIRES_KEY_PREFIX
} from '../utils/calculations';
import { saveSettings } from './Settings';

function formatMMSS(totalSeconds) {
  const mins = Math.floor(totalSeconds / 60);
  const secs = Math.floor(totalSeconds % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export default function LiveGpsMeter({
  t,
  settings,
  setSettings,
  isFullScreen = false,
  onClose,
  onLaunchFullScreen,
}) {
  // 'idle' | 'running' | 'paused' | 'ended'
  const [status, setStatus] = useState('idle');
  const [distanceKm, setDistanceKm] = useState(0);
  const [speedKmh, setSpeedKmh] = useState(0);
  const [speedMs, setSpeedMs] = useState(0);
  const [waitingSeconds, setWaitingSeconds] = useState(0);
  const [waitBillingEnabled, setWaitBillingEnabled] = useState(() => settings?.enableWaitingCharge !== false);
  const [signalStatus, setSignalStatus] = useState('idle'); // 'idle' | 'searching' | 'good' | 'error'
  const [gpsError, setGpsError] = useState('');
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [savedToTracker, setSavedToTracker] = useState(false);
  const [toast, setToast] = useState('');

  const watchIdRef = useRef(null);
  const wakeLockRef = useRef(null);
  const lastCoordsRef = useRef(null);
  const statusRef = useRef(status);
  const speedMsRef = useRef(0);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    if (status === 'idle') {
      setWaitBillingEnabled(settings?.enableWaitingCharge !== false);
    }
  }, [settings?.enableWaitingCharge, status]);

  const showToast = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2500);
  };

  // Configured meter rates
  const firstKmFare = parseFloat(settings?.firstKmFare) || (settings?.vehicleType === 'threeWheeler' ? 100 : 75);
  const secondKmRate = parseFloat(settings?.secondKmRate) || (settings?.vehicleType === 'threeWheeler' ? 85 : 55);
  const waitingRatePerMin = settings?.waitingRatePerMin !== undefined && settings?.waitingRatePerMin !== null
    ? parseFloat(settings.waitingRatePerMin)
    : (settings?.vehicleType === 'threeWheeler' ? 5 : 4);

  // Live fare calculation
  const distanceFare = useMemo(() => {
    if (status === 'idle' && distanceKm === 0) return 0;
    return Math.max(firstKmFare, calcMeterFare(distanceKm, firstKmFare, secondKmRate));
  }, [status, distanceKm, firstKmFare, secondKmRate]);

  const waitingCharge = waitBillingEnabled ? (waitingSeconds / 60) * waitingRatePerMin : 0;
  const totalLiveFare = distanceFare + waitingCharge;

  // Running cost & profit estimates
  const fuelCostPerKm = calcFuelCostPerKm(settings?.petrolPrice || 320, settings?.kmPerLiter || 22);
  const estFuelCost = fuelCostPerKm * distanceKm;
  const estMaintCost = (settings?.maintenancePerKm || 0) * distanceKm;
  const estTotalCost = estFuelCost + estMaintCost;
  const estNetProfit = totalLiveFare - estTotalCost;

  // Screen Wake Lock helpers
  const acquireWakeLock = async () => {
    if ('wakeLock' in navigator) {
      try {
        if (wakeLockRef.current) return;
        wakeLockRef.current = await navigator.wakeLock.request('screen');
        setWakeLockActive(true);
        wakeLockRef.current.addEventListener('release', () => {
          wakeLockRef.current = null;
          setWakeLockActive(false);
        });
      } catch (err) {
        setWakeLockActive(false);
      }
    }
  };

  const releaseWakeLock = async () => {
    if (wakeLockRef.current) {
      try {
        await wakeLockRef.current.release();
      } catch (err) {
        // ignore
      }
      wakeLockRef.current = null;
    }
    setWakeLockActive(false);
  };

  // Engage Wake Lock automatically while Full-Screen Cockpit is open
  useEffect(() => {
    if (isFullScreen) {
      acquireWakeLock();
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && (isFullScreen || statusRef.current === 'running')) {
        acquireWakeLock();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isFullScreen]);

  // Auto-waiting 1-second timer when hire is active & wait billing is ON (speed < 1.4 m/s or paused)
  useEffect(() => {
    if ((status !== 'running' && status !== 'paused') || !waitBillingEnabled) return;
    const interval = setInterval(() => {
      if (status === 'paused' || speedMsRef.current < 1.4) {
        setWaitingSeconds((prev) => prev + 1);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [status, waitBillingEnabled]);

  // Stop GPS watcher helper
  const stopWatchingGps = () => {
    if (watchIdRef.current !== null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopWatchingGps();
      releaseWakeLock();
    };
  }, []);

  // Start GPS watchPosition
  const startWatchingGps = () => {
    if (!('geolocation' in navigator)) {
      setSignalStatus('error');
      setGpsError(t.gpsNotSupported || 'Geolocation is not supported by this browser.');
      return false;
    }

    setSignalStatus('searching');
    setGpsError('');

    watchIdRef.current = navigator.geolocation.watchPosition(
      (position) => {
        const { latitude, longitude, accuracy, speed } = position.coords;

        // Anti-drift filter 1: ignore noisy updates (> 30m accuracy)
        if (accuracy && accuracy > 30) {
          setSignalStatus('searching');
          return;
        }

        setSignalStatus('good');
        setGpsError('');

        const currentSpeedMs = speed !== null && speed !== undefined && !isNaN(speed) ? Math.max(0, speed) : 0;
        speedMsRef.current = currentSpeedMs;
        setSpeedMs(currentSpeedMs);
        setSpeedKmh(Math.round(currentSpeedMs * 3.6));

        if (statusRef.current !== 'running') return;

        if (lastCoordsRef.current) {
          const segKm = calcHaversineDistanceKm(
            lastCoordsRef.current.latitude,
            lastCoordsRef.current.longitude,
            latitude,
            longitude
          );
          const segMeters = segKm * 1000;

          // Anti-drift filter 2: ignore micro-jumps under 8m when speed is near zero
          if (segMeters < 8 && currentSpeedMs < 1.4) {
            return;
          }

          if (segMeters > 0) {
            setDistanceKm((prev) => prev + segKm);
            lastCoordsRef.current = { latitude, longitude };
          }
        } else {
          lastCoordsRef.current = { latitude, longitude };
        }
      },
      (err) => {
        if (err.code === 1) {
          setSignalStatus('error');
          setGpsError(t.gpsPermissionDenied || 'Location permission denied.');
        } else if (err.code === 2) {
          setSignalStatus('searching');
          setGpsError(t.gpsUnavailable || 'GPS signal unavailable.');
        } else {
          setSignalStatus('searching');
          setGpsError(t.gpsTimeout || 'GPS signal timed out.');
        }
      },
      {
        enableHighAccuracy: true,
        maximumAge: 1000,
        timeout: 10000,
      }
    );
    return true;
  };

  const handleStartHire = () => {
    setDistanceKm(0);
    setSpeedKmh(0);
    setSpeedMs(0);
    setWaitingSeconds(0);
    setWaitBillingEnabled(settings?.enableWaitingCharge !== false);
    setSavedToTracker(false);
    lastCoordsRef.current = null;
    speedMsRef.current = 0;

    if (startWatchingGps()) {
      setStatus('running');
      acquireWakeLock();
    }
  };

  const handlePauseResume = () => {
    if (status === 'running') {
      setStatus('paused');
      setSpeedKmh(0);
      setSpeedMs(0);
      speedMsRef.current = 0;
      lastCoordsRef.current = null;
    } else if (status === 'paused') {
      lastCoordsRef.current = null;
      setStatus('running');
      acquireWakeLock();
    }
  };

  const handleEndHire = () => {
    stopWatchingGps();
    if (!isFullScreen) {
      releaseWakeLock();
    }
    setStatus('ended');
    setSpeedKmh(0);
    setSpeedMs(0);
    speedMsRef.current = 0;
  };

  const handleNewHire = () => {
    stopWatchingGps();
    if (!isFullScreen) {
      releaseWakeLock();
    }
    setStatus('idle');
    setDistanceKm(0);
    setSpeedKmh(0);
    setSpeedMs(0);
    setWaitingSeconds(0);
    setWaitBillingEnabled(settings?.enableWaitingCharge !== false);
    setSignalStatus('idle');
    setGpsError('');
    setSavedToTracker(false);
    lastCoordsRef.current = null;
    speedMsRef.current = 0;
  };

  const handleExitFullScreen = () => {
    if (status === 'running' || status === 'paused') {
      if (!window.confirm(t.cockpitExitConfirm || 'A hire is currently active! Exit GPS meter?')) {
        return;
      }
    }
    stopWatchingGps();
    releaseWakeLock();
    if (onClose) onClose();
  };

  const handleSaveToTracker = () => {
    if (savedToTracker) return;
    const today = getTodayKey();
    const effectiveDist = Math.max(0.1, parseFloat(distanceKm.toFixed(2)));
    const finalFare = Math.round(totalLiveFare);

    const hire = calcHireProfit({
      earnings: finalFare,
      tripDistance: effectiveDist,
      isRoundTrip: false,
      settings,
      hireType: 'road',
      commissionRate: 0,
      passengerDeduction: 0,
      paymentMethod: 'cash',
    });

    hire.id = Date.now();
    hire.time = new Date().toLocaleTimeString('en-LK', { hour: '2-digit', minute: '2-digit' });

    try {
      const existingRaw = localStorage.getItem(HIRES_KEY_PREFIX + today);
      const existing = existingRaw ? JSON.parse(existingRaw) : [];
      localStorage.setItem(HIRES_KEY_PREFIX + today, JSON.stringify([...existing, hire]));
      registerDateInIndex(today);

      if (setSettings && settings) {
        const currentKm = parseFloat(settings.kmSinceService) || 0;
        const updated = {
          ...settings,
          kmSinceService: Math.round((currentKm + effectiveDist) * 10) / 10,
        };
        setSettings(updated);
        saveSettings(updated);
      }

      setSavedToTracker(true);
      showToast(t.gpsSavedToast || "Saved GPS hire to Today's Profit!");
    } catch (e) {
      console.error('Failed to save GPS hire:', e);
    }
  };

  // Cockpit Status Pill State
  const isWaitingState = status === 'paused' || (status === 'running' && speedMs < 1.4);
  const cockpitStatusMeta = status === 'idle'
    ? {
        label: t.cockpitForHire || 'FOR HIRE',
        classes: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
        dot: 'bg-emerald-400',
      }
    : isWaitingState
    ? {
        label: t.cockpitWaiting || 'WAITING',
        classes: 'bg-amber-500/15 border-amber-500/40 text-amber-300',
        dot: 'bg-amber-400 animate-pulse',
      }
    : status === 'running'
    ? {
        label: t.cockpitHiredMoving || 'HIRED • MOVING',
        classes: 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300',
        dot: 'bg-cyan-400 animate-pulse',
      }
    : {
        label: t.cockpitReceiptTitle || 'ENDED',
        classes: 'bg-slate-800 border-slate-700 text-slate-300',
        dot: 'bg-slate-400',
      };

  const gpsSignalBadge = signalStatus === 'good'
    ? { dot: 'bg-emerald-400', text: 'text-emerald-400', label: t.cockpitSignalGood || 'Good' }
    : signalStatus === 'idle'
    ? { dot: 'bg-slate-500', text: 'text-slate-400', label: t.cockpitSignalGood || 'Good' }
    : { dot: 'bg-amber-400 animate-pulse', text: 'text-amber-300', label: t.cockpitSignalWeak || 'Weak' };

  // ============================================================================
  // FULL-SCREEN COCKPIT OVERLAY (fixed inset-0 z-50, 100dvh)
  // ============================================================================
  if (isFullScreen) {
    return (
      <div className="fixed inset-0 z-[60] h-[100dvh] w-full max-w-md mx-auto bg-slate-950 text-slate-100 flex flex-col justify-between px-4 pt-3 pb-5 select-none overflow-hidden">
        {/* Compact Top Bar */}
        <div className="flex items-center justify-between gap-2 shrink-0 pb-2 border-b border-slate-900">
          <button
            type="button"
            onClick={handleExitFullScreen}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-300 hover:text-white text-xs font-bold active:scale-95 transition-all"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>{t.cockpitBack || 'Back'}</span>
          </button>

          {/* Center: Live Status Pill + GPS Signal */}
          <div className="flex items-center gap-1.5">
            <div className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-extrabold tracking-wide ${cockpitStatusMeta.classes}`}>
              <span className={`w-2 h-2 rounded-full ${cockpitStatusMeta.dot}`} />
              <span>{cockpitStatusMeta.label}</span>
            </div>
            <div className="flex items-center gap-1 px-2 py-1 rounded-full bg-slate-900 border border-slate-800 text-[10px] font-mono font-bold">
              <span className={`w-1.5 h-1.5 rounded-full ${gpsSignalBadge.dot}`} />
              <span className={gpsSignalBadge.text}>{gpsSignalBadge.label}</span>
            </div>
          </div>

          {/* Right: Wake Lock Active Icon */}
          <div
            title={t.gpsWakeLockActive || 'Screen awake'}
            className={`w-8 h-8 rounded-xl border flex items-center justify-center transition-all ${
              wakeLockActive
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-400'
                : 'bg-slate-900 border-slate-800 text-slate-500'
            }`}
          >
            <Sun className="w-4 h-4" />
          </div>
        </div>

        {/* GPS Error Banner (if any) */}
        {gpsError && (
          <div className="mt-2 bg-rose-500/15 border border-rose-500/40 rounded-xl px-3 py-2 text-[11px] text-rose-300 flex items-center gap-2 shrink-0">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            <span className="truncate">{gpsError}</span>
          </div>
        )}

        {/* Primary Hero Card (Top ~40% of screen) */}
        <div className="flex-[4] flex flex-col justify-center my-2">
          <div className={`h-full rounded-3xl border-2 p-5 flex flex-col items-center justify-center text-center shadow-2xl transition-all ${
            status === 'running'
              ? 'bg-gradient-to-br from-emerald-950/50 via-slate-900 to-slate-950 border-emerald-500/50'
              : status === 'paused'
              ? 'bg-gradient-to-br from-amber-950/40 via-slate-900 to-slate-950 border-amber-500/50'
              : 'bg-gradient-to-br from-slate-900 via-slate-900 to-slate-950 border-slate-800'
          }`}>
            <span className="text-xs font-extrabold uppercase tracking-[0.2em] text-slate-400 mb-2">
              {t.cockpitTotalFareLkr || 'TOTAL FARE (LKR)'}
            </span>

            <div className={`text-6xl sm:text-7xl font-black font-mono tabular-nums tracking-tight leading-none my-2 ${
              status === 'idle' ? 'text-slate-500' : 'text-emerald-400'
            }`}>
              {totalLiveFare.toFixed(2)}
            </div>

            {/* Subtle Rate Card Footer + Wait Billing Pill + Driver-Only Profit Pill */}
            <div className="mt-3 space-y-2 w-full">
              <p className="text-[11px] text-slate-400 font-mono">
                1st km: <strong className="text-slate-200">LKR {firstKmFare}</strong> • After: <strong className="text-slate-200">LKR {secondKmRate}/km</strong> • Wait: <strong className={waitBillingEnabled ? 'text-amber-300' : 'text-slate-500 line-through'}>LKR {waitingRatePerMin}/min</strong>
              </p>

              <div className="flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => setWaitBillingEnabled((v) => !v)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-[11px] font-bold transition-all active:scale-95 ${
                    waitBillingEnabled
                      ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                      : 'bg-slate-900 border-slate-700 text-slate-400'
                  }`}
                >
                  <Clock className="w-3 h-3" />
                  <span>{waitBillingEnabled ? (t.waitBillingOn || 'Wait Billing: ON') : (t.waitBillingOff || 'Wait Billing: OFF')}</span>
                </button>

                {status !== 'idle' && (
                  <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-950/80 border border-slate-800 text-[11px] font-mono">
                    <span className="text-slate-400">{t.cockpitEstProfit || 'Est. Profit:'}</span>
                    <span className={`font-bold ${estNetProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {estNetProfit >= 0 ? '+' : ''}{formatLKR(estNetProfit)}
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Secondary Telemetry Grid (Middle ~30% of screen — 3 Large High-Contrast Tiles) */}
        <div className="flex-[3] grid grid-cols-3 gap-2.5 my-1">
          {/* Distance */}
          <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-3 flex flex-col items-center justify-center text-center shadow-lg">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">
              {t.gpsDistanceLabel || 'Distance'}
            </span>
            <span className="text-3xl sm:text-4xl font-black font-mono tabular-nums text-sky-400 leading-none">
              {distanceKm.toFixed(2)}
            </span>
            <span className="text-[11px] font-mono text-slate-500 mt-1">km</span>
          </div>

          {/* Waiting Time */}
          <div className={`border rounded-2xl p-3 flex flex-col items-center justify-center text-center shadow-lg transition-all ${
            waitBillingEnabled
              ? 'bg-slate-900/90 border-slate-800'
              : 'bg-slate-950/60 border-slate-800/60 opacity-60'
          }`}>
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">
              {t.gpsWaitingLabel || 'Waiting'}
            </span>
            {waitBillingEnabled ? (
              <>
                <span className="text-3xl sm:text-4xl font-black font-mono tabular-nums text-amber-400 leading-none">
                  {formatMMSS(waitingSeconds)}
                </span>
                <span className="text-[11px] font-mono text-slate-500 mt-1">mm:ss</span>
              </>
            ) : (
              <>
                <span className="text-2xl sm:text-3xl font-black font-mono text-slate-500 leading-none">
                  OFF
                </span>
                <span className="text-[10px] font-mono text-slate-600 mt-1">{formatMMSS(waitingSeconds)}</span>
              </>
            )}
          </div>

          {/* Live Speed */}
          <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-3 flex flex-col items-center justify-center text-center shadow-lg">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">
              {t.gpsSpeedLabel || 'Speed'}
            </span>
            <span className="text-3xl sm:text-4xl font-black font-mono tabular-nums text-emerald-400 leading-none">
              {speedKmh}
            </span>
            <span className="text-[11px] font-mono text-slate-500 mt-1">km/h</span>
          </div>
        </div>

        {/* Large Thumb-Friendly Controls (Bottom ~30% of screen) */}
        <div className="flex-[2.5] flex flex-col justify-end pt-2 shrink-0">
          {status === 'idle' && (
            <button
              type="button"
              onClick={handleStartHire}
              className="w-full h-20 rounded-2xl bg-emerald-500 hover:bg-emerald-600 active:scale-[0.98] text-white font-bold text-2xl shadow-xl shadow-emerald-500/25 flex items-center justify-center gap-3 transition-all"
            >
              <Play className="w-7 h-7 fill-current" />
              <span>{t.cockpitStartHire || 'START HIRE'}</span>
            </button>
          )}

          {(status === 'running' || status === 'paused') && (
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={handlePauseResume}
                className={`h-20 rounded-2xl border-2 active:scale-[0.98] font-bold text-lg sm:text-xl flex items-center justify-center gap-2 transition-all ${
                  status === 'paused'
                    ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300'
                    : 'bg-amber-500/20 border-amber-500 text-amber-300'
                }`}
              >
                {status === 'paused' ? (
                  <>
                    <Play className="w-6 h-6 fill-current" />
                    <span>{t.cockpitResumeHire || 'RESUME'}</span>
                  </>
                ) : (
                  <>
                    <Pause className="w-6 h-6" />
                    <span>{t.cockpitPauseWait || 'PAUSE / WAIT'}</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleEndHire}
                className="h-20 rounded-2xl bg-rose-600 hover:bg-rose-700 active:scale-[0.98] text-white font-bold text-lg sm:text-xl shadow-xl shadow-rose-600/25 flex items-center justify-center gap-2 transition-all"
              >
                <Square className="w-6 h-6 fill-current" />
                <span>{t.cockpitEndHire || 'END HIRE'}</span>
              </button>
            </div>
          )}

          {status === 'ended' && (
            <button
              type="button"
              onClick={handleNewHire}
              className="w-full h-20 rounded-2xl bg-emerald-500 hover:bg-emerald-600 active:scale-[0.98] text-white font-bold text-xl shadow-xl shadow-emerald-500/25 flex items-center justify-center gap-2.5 transition-all"
            >
              <RotateCcw className="w-6 h-6" />
              <span>{t.gpsResetMeter || 'New Hire'}</span>
            </button>
          )}
        </div>

        {/* Hire Receipt & Save Modal */}
        {status === 'ended' && (
          <div className="fixed inset-0 z-[70] bg-slate-950/90 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
            <div className="w-full max-w-sm bg-slate-900 border border-slate-700 rounded-3xl p-5 shadow-2xl space-y-4">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <h3 className="text-sm font-extrabold text-white uppercase tracking-wider flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-amber-400" />
                  {t.cockpitReceiptTitle || 'Hire Receipt & Save'}
                </h3>
                <button
                  type="button"
                  onClick={handleNewHire}
                  className="p-1.5 rounded-xl bg-slate-800 text-slate-400 hover:text-white transition-colors"
                  aria-label="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Hero Final Fare */}
              <div className="bg-slate-950 border border-emerald-500/30 rounded-2xl p-4 text-center">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                  {t.cockpitFinalFare || 'Final Fare'}
                </span>
                <div className="text-4xl font-black font-mono tabular-nums text-emerald-400">
                  {formatLKR(totalLiveFare)}
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex justify-between items-center py-1.5 border-b border-slate-800/80">
                  <span className="text-slate-400">{t.cockpitTotalKm || 'Total Distance'}</span>
                  <span className="font-mono font-bold text-sky-300">{distanceKm.toFixed(2)} km</span>
                </div>
                <div className="flex justify-between items-center py-1.5 border-b border-slate-800/80">
                  <span className="text-slate-400">{t.cockpitWaitTime || 'Waiting Time'} ({formatMMSS(waitingSeconds)})</span>
                  <span className="font-mono font-bold text-amber-300">+{formatLKR(waitingCharge)}</span>
                </div>
                <div className="flex justify-between items-center py-1.5 border-b border-slate-800/80">
                  <span className="text-slate-400 flex items-center gap-1">
                    <Fuel className="w-3.5 h-3.5 text-amber-400" />
                    {t.gpsEstFuelCost || 'Est. Fuel Cost'}
                  </span>
                  <span className="font-mono font-semibold text-amber-400">-{formatLKR(estFuelCost)}</span>
                </div>
                <div className="flex justify-between items-center py-1.5 border-b border-slate-800/80">
                  <span className="text-slate-400 flex items-center gap-1">
                    <Wrench className="w-3.5 h-3.5 text-sky-400" />
                    {t.gpsEstMaintCost || 'Est. Maintenance'}
                  </span>
                  <span className="font-mono font-semibold text-sky-400">-{formatLKR(estMaintCost)}</span>
                </div>
                <div className="flex justify-between items-center pt-1">
                  <span className="text-emerald-400 font-bold text-sm">{t.gpsEstNetProfit || 'Est. Net Profit'}</span>
                  <span className={`text-lg font-black font-mono tabular-nums ${estNetProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {formatLKR(estNetProfit)}
                  </span>
                </div>
              </div>

              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  disabled={savedToTracker}
                  onClick={handleSaveToTracker}
                  className={`w-full py-3.5 rounded-2xl font-bold text-sm flex items-center justify-center gap-2 transition-all active:scale-[0.98] ${
                    savedToTracker
                      ? 'bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 cursor-default'
                      : 'bg-sky-500 hover:bg-sky-600 text-white shadow-lg shadow-sky-500/25'
                  }`}
                >
                  {savedToTracker ? (
                    <>
                      <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                      <span>{t.gpsAlreadySaved || "Saved to Today's Profit ✓"}</span>
                    </>
                  ) : (
                    <>
                      <BookmarkCheck className="w-4 h-4" />
                      <span>{t.gpsSaveToTracker || "Save to Today's Profit (Road Pickup)"}</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleNewHire}
                  className="w-full py-3 rounded-2xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs flex items-center justify-center gap-1.5 transition-all"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>{t.gpsResetMeter || 'New Hire'}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Toast Feedback */}
        {toast && (
          <div className="fixed bottom-6 left-1/2 -translate-x-1/2 w-[90%] max-w-sm bg-slate-900 border border-emerald-500/40 text-emerald-300 text-xs font-semibold px-4 py-3 rounded-xl shadow-2xl flex items-center gap-2 z-[80]">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{toast}</span>
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // INLINE COMPACT MODE (inside Trip Cost tab)
  // ============================================================================
  return (
    <div className="space-y-4 animate-fade-in">
      {/* Prominent Full-Screen Cockpit Launch Button */}
      {onLaunchFullScreen && (
        <button
          type="button"
          onClick={onLaunchFullScreen}
          className="w-full py-3.5 px-4 rounded-2xl bg-gradient-to-r from-emerald-500 to-cyan-600 hover:from-emerald-600 hover:to-cyan-700 active:scale-[0.98] text-white font-extrabold text-sm shadow-lg shadow-emerald-500/25 flex items-center justify-center gap-2 transition-all"
        >
          <Maximize2 className="w-4 h-4" />
          <span>{t.launchFullScreenMeter || 'Launch Full-Screen GPS Meter'}</span>
        </button>
      )}

      {/* Big Digital Taximeter Display Card */}
      <div className={`rounded-2xl p-4 border-2 shadow-xl transition-all ${
        status === 'running'
          ? 'bg-gradient-to-br from-emerald-950/60 via-slate-900 to-slate-950 border-emerald-500/60 shadow-emerald-500/10'
          : status === 'paused'
          ? 'bg-gradient-to-br from-amber-950/50 via-slate-900 to-slate-950 border-amber-500/50 shadow-amber-500/10'
          : 'bg-gradient-to-br from-slate-900 via-slate-900 to-slate-950 border-slate-800 shadow-black/30'
      }`}>
        <div className="flex items-center justify-between mb-3 pb-2 border-b border-slate-800/80">
          <div className="flex items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full ${cockpitStatusMeta.dot}`} />
            <span className="text-xs font-bold text-slate-200">{cockpitStatusMeta.label}</span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setWaitBillingEnabled((v) => !v)}
              className={`text-[10px] px-2 py-0.5 rounded-full border font-bold transition-all active:scale-95 ${
                waitBillingEnabled
                  ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                  : 'bg-slate-950 border-slate-800 text-slate-500'
              }`}
            >
              {waitBillingEnabled ? (t.waitBillingOn || 'Wait Billing: ON') : (t.waitBillingOff || 'Wait Billing: OFF')}
            </button>
            <span className={`text-[10px] px-2 py-0.5 rounded-full bg-slate-950 border border-slate-800 font-mono font-bold ${gpsSignalBadge.text}`}>
              {gpsSignalBadge.label}
            </span>
          </div>
        </div>

        {/* Digital Fare Readout */}
        <div className="bg-slate-950/90 border border-slate-800 rounded-2xl p-4 text-center shadow-inner mb-3.5">
          <span className="text-[11px] font-bold uppercase tracking-widest text-slate-400 block mb-1">
            {t.cockpitTotalFareLkr || 'TOTAL FARE (LKR)'}
          </span>
          <div className={`text-4xl sm:text-5xl font-black font-mono tabular-nums tracking-tight my-1 ${
            status === 'idle' ? 'text-slate-500' : 'text-emerald-400'
          }`}>
            {totalLiveFare.toFixed(2)}
          </div>
          {status === 'running' && waitBillingEnabled && speedMs < 1.4 && (
            <div className="inline-flex items-center gap-1.5 mt-1 px-2.5 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/30 text-[10px] text-amber-300 font-semibold">
              <Clock className="w-3 h-3 text-amber-400" />
              <span>{t.gpsAutoWaitingActive || 'Auto-waiting active (speed < 5 km/h)'}</span>
            </div>
          )}
        </div>

        {/* 3 Live Telemetry Badges */}
        <div className="grid grid-cols-3 gap-2">
          <div className="bg-slate-950/80 border border-slate-800/80 rounded-xl p-2.5 text-center">
            <span className="text-[10px] text-slate-400 font-semibold block mb-0.5">
              {t.gpsDistanceLabel || 'Distance'}
            </span>
            <span className="text-base font-black font-mono tabular-nums text-sky-400">
              {distanceKm.toFixed(2)} <span className="text-[10px] font-normal text-slate-400">km</span>
            </span>
          </div>

          <div className={`border rounded-xl p-2.5 text-center transition-all ${
            waitBillingEnabled
              ? 'bg-slate-950/80 border-slate-800/80'
              : 'bg-slate-950/40 border-slate-800/50 opacity-60'
          }`}>
            <span className="text-[10px] text-slate-400 font-semibold block mb-0.5">
              {t.gpsWaitingLabel || 'Waiting'}
            </span>
            <span className={`text-base font-black font-mono tabular-nums ${waitBillingEnabled ? 'text-amber-300' : 'text-slate-500'}`}>
              {waitBillingEnabled ? formatMMSS(waitingSeconds) : 'OFF'}
            </span>
          </div>

          <div className="bg-slate-950/80 border border-slate-800/80 rounded-xl p-2.5 text-center">
            <span className="text-[10px] text-slate-400 font-semibold block mb-0.5">
              {t.gpsSpeedLabel || 'Speed'}
            </span>
            <span className="text-base font-black font-mono tabular-nums text-emerald-400">
              {speedKmh} <span className="text-[10px] font-normal text-slate-400">km/h</span>
            </span>
          </div>
        </div>

        {gpsError && (
          <div className="mt-3 bg-rose-500/15 border border-rose-500/40 rounded-xl p-2.5 text-xs text-rose-300 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{gpsError}</span>
          </div>
        )}
      </div>

      {/* Inline Controls */}
      {status === 'idle' && (
        <button
          type="button"
          onClick={handleStartHire}
          className="w-full py-4 rounded-2xl bg-emerald-500 hover:bg-emerald-600 active:scale-[0.98] text-white font-black text-base shadow-lg shadow-emerald-500/25 flex items-center justify-center gap-2.5 transition-all"
        >
          <Play className="w-5 h-5 fill-current" />
          <span>{t.gpsStartHire || 'Start Hire'}</span>
        </button>
      )}

      {(status === 'running' || status === 'paused') && (
        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={handlePauseResume}
            className="py-4 rounded-2xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 active:scale-[0.98] text-amber-300 font-bold text-sm flex items-center justify-center gap-2 transition-all"
          >
            {status === 'running' ? (
              <>
                <Pause className="w-5 h-5" />
                <span>{t.cockpitPauseWait || 'PAUSE / WAIT'}</span>
              </>
            ) : (
              <>
                <Play className="w-5 h-5 fill-current" />
                <span>{t.cockpitResumeHire || 'RESUME'}</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleEndHire}
            className="py-4 rounded-2xl bg-rose-600 hover:bg-rose-700 active:scale-[0.98] text-white font-black text-sm shadow-lg shadow-rose-600/25 flex items-center justify-center gap-2 transition-all"
          >
            <Square className="w-4 h-4 fill-current" />
            <span>{t.cockpitEndHire || 'END HIRE'}</span>
          </button>
        </div>
      )}

      {status === 'ended' && (
        <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 space-y-3 shadow-xl animate-slide-up">
          <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
            <h3 className="text-xs font-bold text-white uppercase tracking-wider flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-amber-400" />
              {t.gpsSummaryTitle || 'Completed Hire Summary'}
            </h3>
            <button
              type="button"
              onClick={handleNewHire}
              className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200 bg-slate-950 border border-slate-800 px-2.5 py-1 rounded-lg active:scale-95 transition-all"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{t.gpsResetMeter || 'New Hire'}</span>
            </button>
          </div>

          <div className="space-y-2 text-xs">
            <div className="flex justify-between items-center py-1 border-b border-slate-800/70">
              <span className="text-slate-400">{t.gpsDistanceLabel || 'Distance'}</span>
              <span className="font-mono font-bold text-sky-300">{distanceKm.toFixed(2)} km</span>
            </div>
            <div className="flex justify-between items-center py-1 border-b border-slate-800/70">
              <span className="text-slate-400">{t.waitingChargeItem || 'Waiting Charge'} ({formatMMSS(waitingSeconds)})</span>
              <span className="font-mono font-bold text-amber-300">+{formatLKR(waitingCharge)}</span>
            </div>
            <div className="flex justify-between items-center py-1 border-b border-slate-800/70">
              <span className="text-slate-400 flex items-center gap-1">
                <Fuel className="w-3.5 h-3.5 text-amber-400" />
                {t.gpsEstFuelCost || 'Est. Fuel Cost'}
              </span>
              <span className="font-mono font-semibold text-amber-400">-{formatLKR(estFuelCost)}</span>
            </div>
            <div className="flex justify-between items-center py-1 border-b border-slate-800/70">
              <span className="text-slate-400 flex items-center gap-1">
                <Wrench className="w-3.5 h-3.5 text-sky-400" />
                {t.gpsEstMaintCost || 'Est. Maintenance'}
              </span>
              <span className="font-mono font-semibold text-sky-400">-{formatLKR(estMaintCost)}</span>
            </div>
            <div className="flex justify-between items-center pt-1">
              <span className="text-emerald-400 font-bold">{t.gpsEstNetProfit || 'Est. Net Profit'}</span>
              <span className={`text-lg font-black font-mono tabular-nums ${estNetProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                {formatLKR(estNetProfit)}
              </span>
            </div>
          </div>

          <button
            type="button"
            disabled={savedToTracker}
            onClick={handleSaveToTracker}
            className={`w-full py-3.5 rounded-xl font-bold text-sm flex items-center justify-center gap-2 transition-all active:scale-[0.98] ${
              savedToTracker
                ? 'bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 cursor-default'
                : 'bg-sky-500 hover:bg-sky-600 text-white shadow-lg shadow-sky-500/25'
            }`}
          >
            {savedToTracker ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                <span>{t.gpsAlreadySaved || "Saved to Today's Profit ✓"}</span>
              </>
            ) : (
              <>
                <BookmarkCheck className="w-4 h-4" />
                <span>{t.gpsSaveToTracker || "Save to Today's Profit (Road Pickup)"}</span>
              </>
            )}
          </button>
        </div>
      )}

      {/* Toast Feedback */}
      {toast && (
        <div className="fixed bottom-24 left-1/2 -translate-x-1/2 w-[90%] max-w-sm bg-slate-900 border border-emerald-500/40 text-emerald-300 text-xs font-semibold px-4 py-3 rounded-xl shadow-2xl flex items-center gap-2 z-50 animate-bounce">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}
