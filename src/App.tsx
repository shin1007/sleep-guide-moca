import { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildArtworkDataUri,
  createQueue,
  getStageLabel,
  sleepLibrary,
  type QueueItem,
  type SleepSettings,
  type StageId,
} from './lib/catalog';
import { createWhiteNoiseController } from './lib/noise';
import { createLoopableSilenceUrl } from './lib/silence';
import { loadSettings, saveSession, saveSettings, type PlaybackSession } from './lib/storage';
import { CharacterDisplay } from './components/characters/CharacterDisplay';
import { ALL_POSES, pickPose } from './lib/pose';

type PlaybackStatus = 'idle' | 'playing' | 'paused';

// 音声の先読みキャッシュ名。変更すると既存ユーザーの取得済み音声が使われなくなる
const MEDIA_CACHE_NAME = 'sleep-guide-moca-media-v1';

// シャッフル間隔（秒）として受け付ける範囲
const SHUFFLE_GAP_MIN_SEC = 0.5;
const SHUFFLE_GAP_MAX_SEC = 60;

// 画面上部の進行表示用。再生順（PMR → 呼吸法 → シャッフル）に並べる
const STAGE_STEPS: { id: StageId; label: string }[] = [
  { id: 'pmr', label: '筋弛緩法' },
  { id: 'breathing', label: '4-7-8呼吸法' },
  { id: 'shuffle', label: '認知シャッフル' },
];

function formatRemaining(ms: number) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}
type GapTimer = ReturnType<typeof window.setTimeout> | null;

export default function App() {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const silenceAudioRef = useRef<HTMLAudioElement | null>(null);
  const noiseControllerRef = useRef<ReturnType<typeof createWhiteNoiseController> | null>(null);
  const gapTimerRef = useRef<GapTimer>(null);
  const silenceRepeatIntervalRef = useRef<number | null>(null);
  const silenceRepeatRemainingRef = useRef<number>(0);
  const silenceEndedHandlerRef = useRef<((this: HTMLAudioElement, ev: Event) => any) | null>(null);
  const trackAdvanceTimerRef = useRef<GapTimer>(null);
  const warmupAbortRef = useRef<AbortController | null>(null);
  const trackTransitionRef = useRef(false);
  const settingsRef = useRef<SleepSettings>(loadSettings());
  const currentQueueRef = useRef<QueueItem[]>([]);
  const currentIndexRef = useRef(0);
  const currentPhaseRef = useRef<'track' | 'gap'>('track');
  const currentGapRemainingRef = useRef(0);
  const gapStartedAtRef = useRef(0);
  const currentTimeRef = useRef(0);
  const timerEndsAtRef = useRef<number | null>(null);
  // 一時停止中に凍結したタイマー残り(ms)。null なら凍結していない
  const pausedRemainingRef = useRef<number | null>(null);
  const lastAdvanceAtRef = useRef(0);
  

  const [settings, setSettingsState] = useState<SleepSettings>(() => loadSettings());
  const [status, setStatus] = useState<PlaybackStatus>('idle');
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [phase, setPhase] = useState<'track' | 'gap'>('track');
  const [currentTime, setCurrentTime] = useState(0);
  const [gapRemainingMs, setGapRemainingMs] = useState(0);
  const [timerEndsAt, setTimerEndsAt] = useState<number | null>(null);
  const [pausedRemainingMs, setPausedRemainingMs] = useState<number | null>(null);
  // シャッフル間隔の入力欄の文字列。入力途中（空欄など）を許すため、設定値とは別に持つ
  const [gapText, setGapText] = useState(() => String(loadSettings().shuffleGapSec));
  const [statusMessage, setStatusMessage] = useState('');
  const statusRef = useRef<PlaybackStatus>('idle');
  // タイマー残り表示用の現在時刻。timerEndsAt がある間だけ1秒ごとに更新する
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeTrack = queue[currentIndex] ?? null;

  useEffect(() => {
    if (!timerEndsAt) {
      return;
    }
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [timerEndsAt]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    noiseControllerRef.current = createWhiteNoiseController();
    return () => {
      noiseControllerRef.current?.destroy();
    };
  }, []);

  // startup: do not auto-restore previous session by design

  useEffect(() => {
    setMediaSession(activeTrack, phase, status);
  }, [activeTrack, phase, status]);

  // progress bar removed: no periodic tick required here

  useEffect(() => {
    warmupSequence();
    return () => {
      warmupAbortRef.current?.abort();
    };
  }, []);

  // 日本語47文字を仮レンダリングして、吹き出しに必要な高さを計測し
  // CSS変数 `--speech-box-height` に設定する。
  // 理由: 実機での折り返しを想定して最適な高さでボックスを固定するため。
  // 計測のタイミング: 起動時のほか、Webフォント読み込み後（フォントで折り返し位置が変わる）と
  // 画面幅の変更時（スマホの縦横回転など）にも計測し直す。
  useEffect(() => {
    let frame = 0;

    const measure = () => {
      try {
        const base = document.querySelector('.speech-text') as HTMLElement | null;
        if (!base) return;
        // クローンを作り、オフスクリーンに追加して高さを測定する（既存のスタイルを継承させるため）
        const clone = base.cloneNode(false) as HTMLElement;
        clone.textContent = 'あ'.repeat(47);
        clone.style.position = 'absolute';
        clone.style.visibility = 'hidden';
        clone.style.left = '-9999px';
        // 実際の吹き出しと同じ幅にして、折り返しを一致させる
        const baseRect = base.getBoundingClientRect();
        if (baseRect.width > 0) {
          clone.style.width = `${Math.ceil(baseRect.width)}px`;
        }
        clone.style.top = '0';
        clone.style.height = 'auto';
        clone.style.maxHeight = 'none';
        clone.style.overflow = 'visible';
        document.body.appendChild(clone);
        const height = Math.ceil(clone.getBoundingClientRect().height);
        clone.remove();
        document.documentElement.style.setProperty('--speech-box-height', `${height}px`);
      } catch {
        // 計測が失敗しても致命的ではないので無視
      }
    };

    const scheduleMeasure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };

    scheduleMeasure();
    void document.fonts?.ready.then(scheduleMeasure);
    window.addEventListener('resize', scheduleMeasure);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (gapTimerRef.current) {
        window.clearTimeout(gapTimerRef.current);
      }
    };
  }, []);

  // スリープタイマーは一時停止中は進めない。
  // 停止時に残り時間を凍結し、再生に戻るときに「今 + 残り」で終了時刻を付け直す。
  // pausePlayback 以外（OS による中断など）で paused になる場合も含めて status で判定する。
  useEffect(() => {
    if (status === 'paused') {
      if (timerEndsAtRef.current && pausedRemainingRef.current === null) {
        const remaining = Math.max(0, timerEndsAtRef.current - Date.now());
        pausedRemainingRef.current = remaining;
        setPausedRemainingMs(remaining);
      }
    } else if (status === 'playing') {
      if (pausedRemainingRef.current !== null) {
        const endsAt = Date.now() + pausedRemainingRef.current;
        pausedRemainingRef.current = null;
        setPausedRemainingMs(null);
        timerEndsAtRef.current = endsAt;
        setTimerEndsAt(endsAt);
      }
    } else {
      pausedRemainingRef.current = null;
      setPausedRemainingMs(null);
    }
  }, [status]);

  useEffect(() => {
    // 凍結中（再開直後で終了時刻をまだ付け替えていない間）は、古い終了時刻で即終了しないよう待つ
    if (!timerEndsAt || status !== 'playing' || pausedRemainingRef.current !== null) {
      return;
    }

    const timeout = window.setTimeout(() => {
      stopPlayback('タイマーが終了しました。');
    }, Math.max(0, timerEndsAt - Date.now()));

    return () => {
      window.clearTimeout(timeout);
    };
  }, [timerEndsAt, status]);

  useEffect(() => {
    const element = audioRef.current;
    if (!element) {
      return;
    }

    const handleEndedNative = () => {
      onAudioEnded();
    };

    const handleTimeUpdateNative = () => {
      onTimeUpdate();
    };

    const handlePauseNative = () => {
      onAudioPause();
    };

    element.addEventListener('ended', handleEndedNative);
    element.addEventListener('timeupdate', handleTimeUpdateNative);
    element.addEventListener('pause', handlePauseNative);
    // Update speech bubble tail position to align with character image center
    function updateSpeechTail() {
      try {
        const img = document.querySelector('.character-image') as HTMLElement | null;
        const bubble = document.querySelector('.speech-text') as HTMLElement | null;
        if (!img || !bubble) return;
        const imgRect = img.getBoundingClientRect();
        const bubbleRect = bubble.getBoundingClientRect();
        const left = imgRect.left + imgRect.width / 2 - bubbleRect.left;
        bubble.style.setProperty('--speech-tail-left', `${left}px`);
      } catch (err) {
        // ignore
      }
    }

    updateSpeechTail();
    window.addEventListener('resize', updateSpeechTail);
    const charImg = document.querySelector('.character-image');
    charImg?.addEventListener('load', updateSpeechTail);

    return () => {
      element.removeEventListener('ended', handleEndedNative);
      element.removeEventListener('timeupdate', handleTimeUpdateNative);
      element.removeEventListener('pause', handlePauseNative);
      window.removeEventListener('resize', updateSpeechTail);
      charImg?.removeEventListener('load', updateSpeechTail);
    };
  }, []);

  useEffect(() => {
    const reassertPlayback = () => {
      if (statusRef.current !== 'playing') {
        return;
      }

      syncNoisePlayback();

      if (currentPhaseRef.current === 'gap') {
        const elapsed = Math.max(0, Date.now() - gapStartedAtRef.current);
        const remaining = Math.max(0, currentGapRemainingRef.current - elapsed);
        currentGapRemainingRef.current = remaining;
        setGapRemainingMs(remaining);

        if (gapTimerRef.current) {
          window.clearTimeout(gapTimerRef.current);
          gapTimerRef.current = null;
        }

        if (document.visibilityState !== 'visible' || remaining <= 0) {
          advanceQueue();
          return;
        }

        gapStartedAtRef.current = Date.now();
        gapTimerRef.current = window.setTimeout(() => {
          gapTimerRef.current = null;
          advanceQueue();
        }, remaining);
      }

      if (audioRef.current) {
        const duration = audioRef.current.duration;
        if (
          currentPhaseRef.current === 'track' &&
          (audioRef.current.ended ||
            (Number.isFinite(duration) && duration > 0 && audioRef.current.currentTime >= duration - 0.05))
        ) {
          onAudioEnded();
          return;
        }

        if (audioRef.current.paused) {
          void audioRef.current.play().then(() => {
            armTrackAdvanceTimer();
          }).catch(() => {});
        } else if (currentPhaseRef.current === 'track') {
          armTrackAdvanceTimer();
        }
      }

      if (silenceAudioRef.current) {
        silenceAudioRef.current.muted = true;
        silenceAudioRef.current.volume = 0;
        silenceAudioRef.current.loop = true;
        silenceAudioRef.current.src = createLoopableSilenceUrl();
        void silenceAudioRef.current.play().catch(() => {});
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        reassertPlayback();
      }
    };

    const onPageShow = () => {
      reassertPlayback();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  // Apply volume changes immediately during playback
  useEffect(() => {
    if (status !== 'playing' || trackTransitionRef.current) {
      return;
    }

    setVoiceVolume(clamp(settings.voiceVolume));
  }, [settings.voiceVolume, status]);

  useEffect(() => {
    if (status === 'playing') {
      syncNoisePlayback();
      // Keep silence playing to maintain AudioContext on iOS
      if (silenceAudioRef.current) {
        try {
          silenceAudioRef.current.muted = true;
          silenceAudioRef.current.volume = 0;
          silenceAudioRef.current.src = createLoopableSilenceUrl();
          silenceAudioRef.current.loop = true;
          void silenceAudioRef.current.play().catch(() => {
            // iOS may require user interaction; ignore errors
          });
        } catch {}
      }
    } else {
      // Stop silence when not playing
      if (silenceAudioRef.current) {
        try {
          silenceAudioRef.current.pause();
          silenceAudioRef.current.currentTime = 0;
        } catch {}
      }
    }
  }, [status, settings.noiseVolume, settings.noiseType]);

  function updateSettings(nextSettings: SleepSettings) {
    settingsRef.current = nextSettings;
    setSettingsState(nextSettings);
    // save immediately (no debounce)
    saveSettings(nextSettings);
  }

  function scheduleSessionSave() {
    // save session immediately (no debounce); keep saving but do not auto-restore on startup
    const snapshot = captureSession();
    saveSession(snapshot);
  }

  function clearTrackAdvanceTimer() {
    if (trackAdvanceTimerRef.current) {
      window.clearTimeout(trackAdvanceTimerRef.current);
      trackAdvanceTimerRef.current = null;
    }
  }

  function armTrackAdvanceTimer() {
    clearTrackAdvanceTimer();

    const element = audioRef.current;
    if (!element || currentPhaseRef.current !== 'track' || statusRef.current !== 'playing') {
      return;
    }

    if (!Number.isFinite(element.duration) || element.duration <= 0) {
      return;
    }

    const remainingSeconds = Math.max(0, element.duration - element.currentTime);
    if (remainingSeconds <= 0) {
      return;
    }

    trackAdvanceTimerRef.current = window.setTimeout(() => {
      trackAdvanceTimerRef.current = null;
      if (statusRef.current === 'playing' && currentPhaseRef.current === 'track') {
        onAudioEnded();
      }
    }, remainingSeconds * 1000 + 250);
  }

  function captureSession(): PlaybackSession | null {
    if (!currentQueueRef.current.length) {
      return null;
    }

      return {
      isPlaying: statusRef.current === 'playing',
      queue: currentQueueRef.current.map((item) => ({
        id: item.id,
        stage: item.stage,
        order: item.order,
        title: item.title,
        audioUrl: item.audioUrl,
          delayAfterMs: item.delayAfterMs,
          silenceRepeat: item.silenceRepeat,
      })),
      currentIndex: currentIndexRef.current,
      currentTime: currentTimeRef.current,
      phase: currentPhaseRef.current,
      gapRemainingMs: currentGapRemainingRef.current,
      timerEndsAt: timerEndsAtRef.current,
      updatedAt: Date.now(),
    };
  }

  function startPlayback() {
    // 立ち絵は1枚が大きいので、再生開始時に先読みしておく（切替時に待たせないため）
    ALL_POSES.forEach((src) => {
      new Image().src = `${src}?v=${new Date().toISOString().split('T')[0]}`;
    });
    const nextQueue = createQueue(settings);
    currentQueueRef.current = nextQueue;
    currentIndexRef.current = 0;
    currentPhaseRef.current = 'track';
    currentGapRemainingRef.current = 0;
    currentTimeRef.current = 0;

    setQueue(nextQueue);
    setCurrentIndex(0);
    setPhase('track');
    setCurrentTime(0);
    setGapRemainingMs(0);
    const endsAt = Date.now() + settings.timerMinutes * 60_000;
    setTimerEndsAt(endsAt);
    timerEndsAtRef.current = endsAt;
    updateStatus('playing');
    setStatusMessage('再生を開始しました。');

    void startCurrentTrack(nextQueue[0]);

    scheduleSessionSave();
  }

  async function continuePlayback(restored = false) {
    const nextQueue = currentQueueRef.current.length ? currentQueueRef.current : queue;
    if (!nextQueue.length) {
      return;
    }

    updateStatus('playing');
    setStatusMessage('再開しました。');
    if (currentPhaseRef.current === 'track') {
      await startCurrentTrack(nextQueue[currentIndexRef.current] ?? nextQueue[0], currentTimeRef.current);
    } else {
      const nextItem = nextQueue[currentIndexRef.current];
      const silenceRepeat = nextItem?.silenceRepeat ?? 0;
      scheduleGap(currentGapRemainingRef.current || nextItem?.delayAfterMs || 0, silenceRepeat);
    }

    scheduleSessionSave();
  }

  function pausePlayback() {
    if (status !== 'playing') {
      return;
    }

    if (gapTimerRef.current) {
      window.clearTimeout(gapTimerRef.current);
      gapTimerRef.current = null;
    }
    clearTrackAdvanceTimer();

    // clear any repeating-silence activity
    clearSilenceRepeatInterval();

    updateStatus('paused');
    // fade down audio and noise to avoid clicks
    if (audioRef.current) {
      void fadeAudioTo(0, 120).then(() => {
        audioRef.current?.pause();
      });
    }

    // Only stop noise if we're not in a gap (gap keeps noise running)
    if (currentPhaseRef.current !== 'gap' && noiseControllerRef.current) {
      void fadeOutNoiseAndStop();
    }

    if (phase === 'gap') {
      const elapsed = Math.max(0, Date.now() - gapStartedAtRef.current);
      currentGapRemainingRef.current = Math.max(0, gapRemainingMs - elapsed);
      setGapRemainingMs(currentGapRemainingRef.current);
    }

    setStatusMessage('一時停止しました。');
    scheduleSessionSave();
  }

  function stopPlayback(message = '停止しました。') {
    if (gapTimerRef.current) {
      window.clearTimeout(gapTimerRef.current);
      gapTimerRef.current = null;
    }
    clearTrackAdvanceTimer();

    // fade out audio then remove src
    if (audioRef.current) {
      void fadeAudioTo(0, 120).then(() => {
        try {
          audioRef.current?.pause();
          if (audioRef.current) {
            audioRef.current.removeAttribute('src');
            audioRef.current.load();
          }
        } catch {}
      });
    }

    if (noiseControllerRef.current) {
      void fadeOutNoiseAndStop();
    }

    // Stop silence audio
    if (silenceAudioRef.current) {
      try {
        silenceAudioRef.current.pause();
        silenceAudioRef.current.currentTime = 0;
      } catch {}
    }
    clearSilenceRepeatInterval();

    currentQueueRef.current = [];
    currentIndexRef.current = 0;
    currentPhaseRef.current = 'track';
    currentGapRemainingRef.current = 0;
    currentTimeRef.current = 0;
    timerEndsAtRef.current = null;

    setQueue([]);
    setCurrentIndex(0);
    setPhase('track');
    setCurrentTime(0);
    setGapRemainingMs(0);
    setTimerEndsAt(null);
    updateStatus('idle');
    setStatusMessage(message);
    saveSession(null);
  }

  async function startCurrentTrack(track: QueueItem | undefined, resumeTime = 0) {
    if (!track || !audioRef.current) {
      return;
    }

    if (gapTimerRef.current) {
      window.clearTimeout(gapTimerRef.current);
      gapTimerRef.current = null;
    }
    clearTrackAdvanceTimer();

    trackTransitionRef.current = true;
    // prepare audio with volume 0 to avoid click
    if (audioRef.current) {
      try {
        audioRef.current.volume = 1;
        setVoiceVolume(0);
        audioRef.current.pause();
        if (audioRef.current.src !== new URL(track.audioUrl, window.location.href).toString()) {
          audioRef.current.src = track.audioUrl;
          audioRef.current.load(); // reset only when source actually changed
        }
        if (resumeTime > 0) {
          audioRef.current.currentTime = resumeTime;
        }
      } catch (err) {
        console.warn('Audio reset warning:', err);
      }
    }
    const voiceVol = clamp(settings.voiceVolume);

    console.log(`Starting track: ${track.speechContent}, volume: ${Math.round(voiceVol * 100)}%, src: ${track.audioUrl}`);

    // Relies on useEffect to manage noise based on status and settings.
    // Noise is started/stopped by pause/continue/stopPlayback functions and useEffect hook.

    try {
      await audioRef.current.play();
      // fade up to desired voice volume
      await fadeAudioTo(voiceVol, 180);
      setPhase('track');
      currentPhaseRef.current = 'track';
      updateStatus('playing');
      setCurrentTime(audioRef.current.currentTime);
      currentTimeRef.current = audioRef.current.currentTime;
      setStatusMessage(`${getStageLabel(track.stage)} を再生中です。`);
      armTrackAdvanceTimer();
    } catch (error) {
      console.error('Play error:', error);
      updateStatus('paused');
      setStatusMessage('再生の開始にユーザー操作が必要です。再開ボタンを押してください。');
    } finally {
      trackTransitionRef.current = false;
    }
  }

  function clearSilenceRepeatInterval() {
    if (silenceRepeatIntervalRef.current) {
      window.clearInterval(silenceRepeatIntervalRef.current);
      silenceRepeatIntervalRef.current = null;
    }
    silenceRepeatRemainingRef.current = 0;
    if (silenceEndedHandlerRef.current && silenceAudioRef.current) {
      silenceAudioRef.current.removeEventListener('ended', silenceEndedHandlerRef.current);
      silenceEndedHandlerRef.current = null;
    }
  }

  function scheduleGap(delayMs: number, silenceRepeat = 0) {
    console.debug('scheduleGap requested', {
      currentIndex: currentIndexRef.current,
      delayMs,
      silenceRepeat,
      currentId: currentQueueRef.current[currentIndexRef.current]?.id,
    });

    if (gapTimerRef.current) {
      window.clearTimeout(gapTimerRef.current);
    }
    clearTrackAdvanceTimer();

    // clear any previous repeated-silence interval
    clearSilenceRepeatInterval();

    const nextDelay = Math.max(0, delayMs);
    // Always schedule the gap even when the tab is not visible. Background
    // throttling can affect timers, so repeated 1s silence uses the audio
    // element's "ended" events which are more reliable in background.

    if (statusRef.current !== 'playing') {
      updateStatus('playing');
    }
    currentPhaseRef.current = 'gap';
    setPhase('gap');
    setGapRemainingMs(nextDelay);
    currentGapRemainingRef.current = nextDelay;
    gapStartedAtRef.current = Date.now();

    if (nextDelay === 0) {
      advanceQueue();
      return;
    }

    // If we have a requested number of 1s silent segments, attempt to play
    // them explicitly (1s × N). We still keep the overall gap timer as a
    // fallback in case playback is blocked.
    if (silenceRepeat > 0 && silenceAudioRef.current) {
      const s = silenceAudioRef.current;
      try {
        s.muted = true;
        s.volume = 0;
        s.loop = false;
        s.src = createLoopableSilenceUrl();
        s.currentTime = 0;
      } catch {}

      silenceRepeatRemainingRef.current = silenceRepeat;

      // Play once immediately.
      try {
        void s.play().catch(() => {});
      } catch {}

      // Use the 'ended' event to chain subsequent 1s silent plays. This is
      // more reliable when the page is backgrounded compared to setInterval.
      const handler = function () {
        // decrement remaining after each ended
        silenceRepeatRemainingRef.current -= 1;
        if (silenceRepeatRemainingRef.current <= 0) {
          // cleanup
          if (silenceEndedHandlerRef.current && silenceAudioRef.current) {
            silenceAudioRef.current.removeEventListener('ended', silenceEndedHandlerRef.current);
          }
          silenceEndedHandlerRef.current = null;
          return;
        }

        try {
          // replay the silence clip
          if (silenceAudioRef.current) {
            silenceAudioRef.current.currentTime = 0;
            void silenceAudioRef.current.play().catch(() => {});
          }
        } catch {}
      };

      silenceEndedHandlerRef.current = handler;
      s.addEventListener('ended', handler);
    }

    gapTimerRef.current = window.setTimeout(() => {
      gapTimerRef.current = null;
      clearSilenceRepeatInterval();
      console.debug('gap timeout fired', { currentIndex: currentIndexRef.current });
      advanceQueue();
    }, nextDelay);
  }

  function advanceQueue() {
    const nextIndex = currentIndexRef.current + 1;
    currentIndexRef.current = nextIndex;
    setCurrentIndex(nextIndex);

    const nextTrack = currentQueueRef.current[nextIndex];
    if (!nextTrack) {
      stopPlayback('すべての工程が完了しました。');
      return;
    }

    setStatusMessage(`次の工程に進みます: ${getStageLabel(nextTrack.stage)}`);
    void startCurrentTrack(nextTrack);
    scheduleSessionSave();
  }

  function getCurrentShuffleGapMs(track: QueueItem) {
    // Use the delay already computed when the queue was built. Prefer the
    // explicit `delayAfterMs`; if that's missing or zero but a
    // `silenceRepeat` exists, use that as a fallback (1s × N).
    if (!track) return 0;
    if (typeof track.delayAfterMs === 'number' && track.delayAfterMs > 0) {
      return track.delayAfterMs;
    }
    if (typeof track.silenceRepeat === 'number' && track.silenceRepeat > 0) {
      return track.silenceRepeat * 1000;
    }
    return 0;
  }

  function onAudioPause() {
    if (trackTransitionRef.current) {
      return;
    }

    const element = audioRef.current;
    if (element && element.ended) {
      return;
    }

    if (
      element &&
      Number.isFinite(element.duration) &&
      element.duration > 0 &&
      element.currentTime >= element.duration - 0.05
    ) {
      return;
    }

    if (currentPhaseRef.current === 'gap') {
      return;
    }

    if (statusRef.current === 'playing') {
      updateStatus('paused');
    }
  }

  function onAudioEnded() {
    const now = Date.now();
    if (now - lastAdvanceAtRef.current < 250) {
      return;
    }
    lastAdvanceAtRef.current = now;

    clearTrackAdvanceTimer();
    const currentTrack = currentQueueRef.current[currentIndexRef.current];
    if (!currentTrack) {
      stopPlayback();
      return;
    }

    const delayAfterMs = getCurrentShuffleGapMs(currentTrack);
    const silenceRepeat = currentTrack.silenceRepeat ?? 0;
    console.debug('onAudioEnded:', { id: currentTrack.id, delayAfterMs, silenceRepeat });
    if (delayAfterMs > 0) {
      scheduleGap(delayAfterMs, silenceRepeat);
      scheduleSessionSave();
      return;
    }

    advanceQueue();
  }

  function onTimeUpdate() {
    const nextTime = audioRef.current?.currentTime ?? 0;
    currentTimeRef.current = nextTime;
    setCurrentTime(nextTime);

    if (currentPhaseRef.current === 'track' && audioRef.current) {
      const duration = audioRef.current.duration;
      if (Number.isFinite(duration) && duration > 0) {
        if (nextTime >= duration - 0.05) {
          onAudioEnded();
          return;
        }

        armTrackAdvanceTimer();
      }
    }
  }

  function adjustSettings(next: Partial<SleepSettings>) {
    updateSettings({ ...settings, ...next });
  }

  function warmupSequence() {
    if (warmupAbortRef.current) {
      warmupAbortRef.current.abort();
    }

    const controller = new AbortController();
    warmupAbortRef.current = controller;
    const warmStages: StageId[] = ['pmr', 'breathing', 'shuffle'];

    const run = async () => {
      for (const stage of warmStages) {
        if (controller.signal.aborted) {
          return;
        }

        const tracks = sleepLibrary.stages[stage];
        if (!tracks.length) {
          continue;
        }

        for (const track of tracks) {
          if (controller.signal.aborted) {
            return;
          }

          try {
            const cache = await caches.open(MEDIA_CACHE_NAME);
            // 取得済みなら通信しない。音声ファイル名は Vite がハッシュ付きにするため、
            // 内容が変われば URL も変わる。よって cache: 'reload' で毎回取り直す必要はない
            // （以前は起動のたびに約11MBを再ダウンロードしていた）。
            if (await cache.match(track.audioUrl)) {
              continue;
            }

            const response = await fetch(track.audioUrl);
            if (!response.ok) {
              continue;
            }

            await cache.put(track.audioUrl, response);
          } catch {
            // warmup is best effort
          }
        }
      }
    };

    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(() => {
        void run();
      });
    } else {
      globalThis.setTimeout(() => {
        void run();
      }, 250);
    }
  }

  function setMediaSession(track: QueueItem | null, currentPhaseValue: 'track' | 'gap', currentStatus: PlaybackStatus) {
    if (!('mediaSession' in navigator)) {
      return;
    }

    const stage = track?.stage ?? 'pmr';
    const label = track ? `${getStageLabel(stage)} / ${track.speechContent}` : '待機中';
    const subtitle = currentPhaseValue === 'gap' ? '次の工程を準備中' : currentStatus === 'playing' ? '再生中' : '停止中';
    navigator.mediaSession.metadata = new window.MediaMetadata({
      title: label,
      artist: '宮舞モカ',
      album: '宮舞モカとおやすみ',
      artwork: [
        { src: buildArtworkDataUri(stage, subtitle), sizes: '96x96', type: 'image/svg+xml' },
        { src: buildArtworkDataUri(stage, subtitle), sizes: '128x128', type: 'image/svg+xml' },
        { src: buildArtworkDataUri(stage, subtitle), sizes: '256x256', type: 'image/svg+xml' },
      ],
    });

    navigator.mediaSession.playbackState = currentStatus === 'playing' ? 'playing' : 'paused';
    navigator.mediaSession.setActionHandler('play', () => {
      if (status === 'playing') {
        return;
      }
      void continuePlayback();
    });
    navigator.mediaSession.setActionHandler('pause', () => pausePlayback());
    navigator.mediaSession.setActionHandler('stop', () => stopPlayback('停止しました。'));
    navigator.mediaSession.setActionHandler('nexttrack', () => advanceQueue());
    navigator.mediaSession.setActionHandler('previoustrack', () => {
      const previousIndex = Math.max(0, currentIndexRef.current - 1);
      if (!currentQueueRef.current.length) {
        return;
      }

      currentIndexRef.current = previousIndex;
      setCurrentIndex(previousIndex);
      void startCurrentTrack(currentQueueRef.current[previousIndex], 0);
    });
  }

  function clamp(value: number) {
    return Math.min(1, Math.max(0, value));
  }

  function ensureVoiceAudioGraph() {
    return audioRef.current;
  }

  function setVoiceVolume(volume: number, timeConstant = 0.02) {
    const clamped = clamp(volume);
    const element = ensureVoiceAudioGraph();
    if (element) {
      try {
        element.volume = clamped;
      } catch {
        // ignore
      }
    }
  }

  function syncNoisePlayback() {
    const noiseVol = clamp(settingsRef.current.noiseVolume * 0.25);
    if (!noiseControllerRef.current) return;
    
    if (noiseVol > 0.001) {
      // Start only on first call, then just adjust volume
      void noiseControllerRef.current.start(noiseVol, settingsRef.current.noiseType, 0.02);
    } else {
      noiseControllerRef.current.setVolume(0);
    }
  }

  function sleep(ms: number) {
    return new Promise((res) => setTimeout(res, ms));
  }

  async function fadeAudioTo(target: number, duration = 200) {
    const start = audioRef.current?.volume ?? 1;
    const delta = target - start;
    if (duration <= 0) {
      setVoiceVolume(clamp(target));
      return;
    }

    const steps = Math.max(4, Math.floor(duration / 16));
    for (let i = 1; i <= steps; i += 1) {
      const v = start + (delta * i) / steps;
      setVoiceVolume(clamp(v));
      // small await to allow browser to apply
      // eslint-disable-next-line no-await-in-loop
      await sleep(Math.floor(duration / steps));
    }
  }

  async function fadeOutNoiseAndStop() {
    const ctrl = noiseControllerRef.current;
    if (!ctrl) return;
    try {
      ctrl.setVolume(0);
      await sleep(80);
    } finally {
      try {
        ctrl.stop();
      } catch {}
    }
  }

  function randomBetween(min: number, max: number, seed: number) {
    const low = Math.min(min, max);
    const high = Math.max(min, max);
    let value = seed >>> 0;
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    const ratio = (value >>> 0) / 4294967296;
    return low + (high - low) * ratio;
  }

  function updateStatus(nextStatus: PlaybackStatus) {
    statusRef.current = nextStatus;
    setStatus(nextStatus);
  }

  const volumeSummary = useMemo(
    () => ({
      voice: Math.round(settings.voiceVolume * 100),
      noise: Math.round(settings.noiseVolume * 0.25 * 100),
    }),
    [settings.noiseVolume, settings.voiceVolume],
  );

  // 再生状況・工程・セリフの内容から、そのときに合う立ち絵を決める
  const poseSrc = pickPose({
    status,
    phase,
    stage: activeTrack?.stage ?? 'pmr',
    text: activeTrack?.speechContent ?? '',
    queueIndex: currentIndex,
    queueLength: queue.length,
  });

  return (
    <main className={`app-shell ${status === 'playing' ? 'is-playing' : ''}`}>
      <audio
        ref={audioRef}
        preload="auto"
        playsInline
        onLoadedMetadata={armTrackAdvanceTimer}
        onDurationChange={armTrackAdvanceTimer}
        onEnded={onAudioEnded}
        onTimeUpdate={onTimeUpdate}
        onError={(e) => {
          const err = audioRef.current?.error;
          const msg = err ? `Audio error: ${err.code} ${err.message}` : 'Unknown audio error';
          console.error(msg, 'src:', audioRef.current?.src);
          setStatusMessage(msg);
        }}
        onPause={onAudioPause}
      />

      {/* Hidden audio element for silence during gaps - keeps AudioContext alive on iOS */}
      <audio
        ref={silenceAudioRef}
        preload="auto"
        playsInline
        muted
        aria-hidden="true"
        tabIndex={-1}
        style={{
          position: 'absolute',
          width: '1px',
          height: '1px',
          opacity: 0,
          pointerEvents: 'none',
          left: '-9999px',
          top: 'auto',
        }}
      />

      <h1 className="app-title">宮舞モカとおやすみ</h1>

      <section className="main-content">
        {/* 3工程の進行表示。再生前は全て未選択、再生中は現在の工程だけ強調する */}
        <ol className="stage-steps" aria-label="睡眠導入の工程">
          {STAGE_STEPS.map((step, index) => {
            const activeIndex = activeTrack ? STAGE_STEPS.findIndex((s) => s.id === activeTrack.stage) : -1;
            const state = index === activeIndex ? 'is-active' : index < activeIndex ? 'is-done' : '';
            return (
              <li
                key={step.id}
                className={`stage-step ${state}`}
                aria-current={index === activeIndex ? 'step' : undefined}
              >
                {step.label}
              </li>
            );
          })}
        </ol>

        <div className="speech-text">{activeTrack?.speechContent ?? '私と一緒に心を落ち着けて、深い眠りに就きましょう'}</div>

        <div className="character-section">
          <div className="hero-buttons">
            <button
              className="primary round-button"
              onClick={status === 'playing' ? pausePlayback : status === 'paused' ? () => void continuePlayback() : startPlayback}
              aria-label={status === 'playing' ? '一時停止' : status === 'paused' ? '再開' : '再生'}
            >
              {status === 'playing' ? <PauseIcon /> : <PlayIcon />}
            </button>
            <button
              className="secondary round-button"
              onClick={() => stopPlayback('停止しました。')}
              aria-label="停止"
            >
              <StopIcon />
            </button>
          </div>
          <div className="character-wrapper">
            <CharacterDisplay src={poseSrc} />
          </div>
        </div>

        <div className="session-info" aria-live="polite">
          {timerEndsAt ? (
            <span className="timer-remaining">残り {formatRemaining(pausedRemainingMs ?? timerEndsAt - nowMs)}</span>
          ) : null}
          {statusMessage ? <p className="status-message">{statusMessage}</p> : null}
        </div>
      </section>

      <section className="controls-grid">
        <article className="panel">
          <h2 className="panel-title">音量</h2>

          <Slider label="ボイス音量" value={settings.voiceVolume} onChange={(value) => adjustSettings({ voiceVolume: value })} />
          <Slider 
            label="ノイズ音量" 
            value={settings.noiseVolume} 
            onChange={(value) => adjustSettings({ noiseVolume: value })} 
            extra={
              <select
                className="noise-select"
                aria-label="ノイズの種類"
                value={settings.noiseType}
                onChange={(e) => adjustSettings({ noiseType: e.target.value as any })}
              >
                <option value="white">ホワイトノイズ</option>
                <option value="pink">ピンクノイズ</option>
                <option value="brown">ブラウンノイズ</option>
              </select>
            }
          />
        </article>

        <article className="panel">
          <h2 className="panel-title">タイマーと間隔</h2>

          <div className="range-grid">
            <label>
              <span>シャッフル間隔（秒）</span>
              <input
                type="number"
                inputMode="decimal"
                min={SHUFFLE_GAP_MIN_SEC}
                max={SHUFFLE_GAP_MAX_SEC}
                step={0.1}
                value={gapText}
                onChange={(event) => {
                  const text = event.target.value;
                  setGapText(text);
                  // 範囲内の数値になったときだけ反映する（空欄や 0 を保存しない）
                  const value = Number(text);
                  if (text !== '' && value >= SHUFFLE_GAP_MIN_SEC && value <= SHUFFLE_GAP_MAX_SEC) {
                    adjustSettings({ shuffleGapSec: value });
                  }
                }}
                onBlur={() => {
                  // 入力欄を離れたとき、範囲外・空欄は有効な値（保存済みの値）に戻す
                  setGapText(String(settings.shuffleGapSec));
                }}
              />
            </label>
            <label>
              <span>スリープタイマー</span>
              <select
                value={settings.timerMinutes}
                onChange={(event) => adjustSettings({ timerMinutes: Number(event.target.value) })}
              >
                {[15, 20, 30, 45, 60, 90].map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {minutes}分
                  </option>
                ))}
              </select>
            </label>
          </div>

          <p className="help-text">一時停止から再開すると、止めた場所の続きから再生します。</p>
        </article>
      </section>

      {/* 再生キューパネルは UI 簡素化のため削除 */}

      <input type="hidden" aria-hidden="true" value={phase} readOnly />
    </main>
  );
}

function Slider({ label, value, onChange, extra }: { label: string; value: number; onChange: (value: number) => void; extra?: React.ReactNode }) {
  return (
    <div className="slider-row">
      <div className="slider-label">
        <span>{label}</span>
        {extra}
      </div>
      <div className="slider-row-controls">
        <input
          type="range"
          aria-label={label}
          min={0}
          max={1}
          step={0.01}
          value={value}
          // 値の分だけトラックを塗るため、CSS 変数で割合を渡す
          style={{ '--fill': `${Math.round(value * 100)}%` } as React.CSSProperties}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <strong className="slider-percentage">{Math.round(value * 100)}%</strong>
      </div>
    </div>
  );
}

function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M5 3.868v16.264A1 1 0 0 0 6.57 21.2l12.86-8.664A1 1 0 0 0 19.43 11.46L6.57 2.796A1 1 0 0 0 5 3.868z" fill="currentColor" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="5" y="4" width="4" height="16" rx="1" fill="currentColor" />
      <rect x="15" y="4" width="4" height="16" rx="1" fill="currentColor" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" />
    </svg>
  );
}