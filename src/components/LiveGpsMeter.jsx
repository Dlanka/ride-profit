import { useState, useEffect, useRef, useMemo } from 'react';
import {
  Play, Pause, Square, RotateCcw, Navigation, Gauge,
  Clock, Fuel, Wrench, CheckCircle2, AlertTriangle,
  Wifi, BookmarkCheck, Sparkles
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

export default function LiveGpsMeter({ t, settings, setSettings }) {
  // 'idle' | 'running' | 'paused' | 'ended'
  const [status, setStatus] = useState('idle');
  const [distanceKm, setDistanceKm] = useState(0);
  const [speedKmh, setSpeedKmh] = useState(0);
  const [waitingSeconds, setWaitingSeconds] = useState(0);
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

  const showToast = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2500);
  };

  //Configured meter rates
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

  const waitingCharge = (waitingSeconds / 60) * waitingRatePerMin;
  const totalLiveFare = distanceFare + waitingCharge;

  // Running cost & profit estimates
  const fuelCostPerKm = calcFuelCostPerKm(settings?.petrolPrice || 320, settings?.kmPerLiter || 22);
  const estFuelCost = fuelCostPerKm * distanceKm;
  const estMaintCost = (settings?.maintenancePerKm || 0) * distanceKm;
  const estTotalCost = estFuelCost + estMaintCost;
  const estNetProfit = totalLiveFare - estTotalCost;

  // Request Screen Wake Lock
  const acquireWakeLock = async () => {
    if ('wakeLock' in navigator) {
      try {
        wakeLockRef.current = await navigator.wakeLock.request('screen');
        setWakeLockActive(true);
        wakeLockRef.current.addEventListener('release', () => {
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

  // Re-acquire Wake Lock if page visibility returns while hire is running
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && statusRef.current === 'running') {
        acquireWakeLock();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, []);

  // Auto-waiting 1-second timer when hire is running and speed < 1.4 m/s (~5 km/h)
  useEffect(() => {
    if (status !== 'running') return;
    const interval = setInterval(() => {
      if (speedMsRef.current < 1.4) {
        setWaitingSeconds((prev) => prev + 1);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [status]);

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

          // Guard against extreme GPS teleport spikes (> 500m in single tick at low speed)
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
    setWaitingSeconds(0);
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
    releaseWakeLock();
    setStatus('ended');
    setSpeedKmh(0);
    speedMsRef.current = 0;
  };

  const handleNewHire = () => {
    stopWatchingGps();
    releaseWakeLock();
    setStatus('idle');
    setDistanceKm(0);
    setSpeedKmh(0);
    setWaitingSeconds(0);
    setSignalStatus('idle');
    setGpsError('');
    setSavedToTracker(false);
    lastCoordsRef.current = null;
    speedMsRef.current = 0;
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

      // Update kmSinceService in settings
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

  // Signal dot styling
  const signalMeta = {
    idle: { dot: 'bg-slate-500', text: 'text-slate-400', label: t.gpsSignalIdle || 'GPS Ready' },
    searching: { dot: 'bg-amber-400 animate-pulse', text: 'text-amber-300', label: t.gpsSignalSearching || 'Searching' },
    good: { dot: 'bg-emerald-400 animate-pulse', text: 'text-emerald-400', label: t.gpsSignalGood || 'GPS Good' },
    error: { dot: 'bg-rose-500', text: 'text-rose-400', label: t.gpsSignalError || 'GPS Error' },
  }[signalStatus];

  return (
    <div className="space-y-4 animate-fade-in">
      {/* Big Digital Taximeter Display Card */}
      <div className={`rounded-2xl p-4 border-2 shadow-xl transition-all ${
        status === 'running'
          ? 'bg-gradient-to-br from-emerald-950/60 via-slate-900 to-slate-950 border-emerald-500/60 shadow-emerald-500/10'
          : status === 'paused'
          ? 'bg-gradient-to-br from-amber-950/50 via-slate-900 to-slate-950 border-amber-500/50 shadow-amber-500/10'
          : 'bg-gradient-to-br from-slate-900 via-slate-900 to-slate-950 border-slate-800 shadow-black/30'
      }`}>
        {/* Top Status Bar */}
        <div className="flex items-center justify-between mb-3 pb-2 border-b border-slate-800/80">
          <div className="flex items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full ${signalMeta.dot}`} />
            <span className={`text-xs font-bold ${signalMeta.text}`}>{signalMeta.label}</span>
          </div>

          <div className="flex items-center gap-1.5">
            {wakeLockActive && (
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 border border-sky-500/30 text-sky-300 font-semibold">
                {t.gpsWakeLockActive || 'Screen awake'}
              </span>
            )}
            {status === 'running' && (
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-bold">
                {t.gpsRunningStatus || 'Meter Running'}
              </span>
            )}
            {status === 'paused' && (
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/20 border border-amber-500/40 text-amber-300 font-bold">
                {t.gpsPausedStatus || 'Meter Paused'}
              </span>
            )}
          </div>
        </div>

        {/* Digital Fare Readout */}
        <div className="bg-slate-950/90 border border-slate-800 rounded-2xl p-4 text-center shadow-inner mb-3.5">
          <span className="text-[11px] font-bold uppercase tracking-widest text-slate-400 block mb-1">
            {t.gpsLiveFare || 'Live Meter Fare'}
          </span>
          <div className={`text-4xl sm:text-5xl font-black font-mono tracking-tight my-1 ${
            status === 'idle' ? 'text-slate-500' : 'text-amber-400'
          }`}>
            {formatLKR(totalLiveFare)}
          </div>
          {status === 'running' && speedMsRef.current < 1.4 && (
            <div className="inline-flex items-center gap-1.5 mt-1 px-2.5 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/30 text-[10px] text-amber-300 font-semibold">
              <Clock className="w-3 h-3 text-amber-400" />
              <span>{t.gpsAutoWaitingActive || 'Auto-waiting active (speed < 5 km/h)'}</span>
            </div>
          )}
        </div>

        {/* 3 Live Telemetry Badges */}
        <div className="grid grid-cols-3 gap-2">
          {/* Distance */}
          <div className="bg-slate-950/80 border border-slate-800/80 rounded-xl p-2.5 text-center">
            <span className="text-[10px] text-slate-400 font-semibold block mb-0.5">
              {t.gpsDistanceLabel || 'Distance'}
            </span>
            <span className="text-sm sm:text-base font-black font-mono text-sky-400">
              {distanceKm.toFixed(2)} <span className="text-[10px] font-normal text-slate-400">km</span>
            </span>
          </div>

          {/* Speed */}
          <div className="bg-slate-950/80 border border-slate-800/80 rounded-xl p-2.5 text-center">
            <span className="text-[10px] text-slate-400 font-semibold block mb-0.5 flex items-center justify-center gap-1">
              <span className={`w-1.5 h-1.5 rounded-full ${signalMeta.dot}`} />
              {t.gpsSpeedLabel || 'Speed'}
            </span>
            <span className="text-sm sm:text-base font-black font-mono text-emerald-400">
              {speedKmh} <span className="text-[10px] font-normal text-slate-400">km/h</span>
            </span>
          </div>

          {/* Waiting Time */}
          <div className="bg-slate-950/80 border border-slate-800/80 rounded-xl p-2.5 text-center">
            <span className="text-[10px] text-slate-400 font-semibold block mb-0.5">
              {t.gpsWaitingLabel || 'Waiting'}
            </span>
            <span className="text-sm sm:text-base font-black font-mono text-amber-300">
              {formatMMSS(waitingSeconds)}
            </span>
          </div>
        </div>

        {/* Rate Schedule Strip */}
        <div className="mt-3 bg-slate-950/60 border border-slate-800/70 rounded-xl px-3 py-2 text-[10px] text-slate-400 font-mono flex items-center justify-between flex-wrap gap-1">
          <span>1st KM: <strong className="text-slate-200">LKR {firstKmFare}</strong></span>
          <span className="text-slate-700">•</span>
          <span>After: <strong className="text-slate-200">LKR {secondKmRate}/km</strong></span>
          <span className="text-slate-700">•</span>
          <span>Wait: <strong className="text-slate-200">LKR {waitingRatePerMin}/min</strong></span>
        </div>

        {/* GPS Error Alert */}
        {gpsError && (
          <div className="mt-3 bg-rose-500/15 border border-rose-500/40 rounded-xl p-2.5 text-xs text-rose-300 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{gpsError}</span>
          </div>
        )}
      </div>

      {/* Large Dashboard-Friendly Control Buttons */}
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
                <span>{t.gpsPauseHire || 'Pause'}</span>
              </>
            ) : (
              <>
                <Play className="w-5 h-5 fill-current" />
                <span>{t.gpsResumeHire || 'Resume'}</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleEndHire}
            className="py-4 rounded-2xl bg-rose-600 hover:bg-rose-700 active:scale-[0.98] text-white font-black text-sm shadow-lg shadow-rose-600/25 flex items-center justify-center gap-2 transition-all"
          >
            <Square className="w-4 h-4 fill-current" />
            <span>{t.gpsEndHire || 'End Hire & Log Trip'}</span>
          </button>
        </div>
      )}

      {/* Completed Hire Summary & 1-Click Log to Today's Profit */}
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
              <span className={`text-lg font-black font-mono ${estNetProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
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
