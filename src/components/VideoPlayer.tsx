import {
    Play, Pause, Volume2, VolumeX, Maximize, Minimize,
    SkipBack, SkipForward, ChevronLeft, Gauge, MessageSquare, Languages,
    History, RotateCcw, Settings, Check, Keyboard, PictureInPicture2, Type, X, Loader2, Timer, Minus, Plus
} from 'lucide-react'
import { useEffect, useRef, useState, useCallback } from 'react'
import Hls from 'hls.js/light'
import { PgsRenderer } from 'libpgs'
import JASSUB from 'jassub'
// The enum isn't exported at runtime, only its type
import type { PgsRendererMode } from 'libpgs/dist/pgsRendererMode'
import { Movie, VideoElementWithTracks, AudioTrack } from '../types'
import { episodeSubtitle } from '../lib/episodes'

interface VideoPlayerProps {
    movie: Movie
    onClose: () => void
    onNext?: () => void
    onPrevious?: () => void
    hasNext?: boolean
    hasPrevious?: boolean
    disableProgress?: boolean
    /** 'prompt' asks whether to resume saved progress; 'resume'/'restart' skip the question. */
    startMode?: 'prompt' | 'resume' | 'restart'
}

type SettingsTab = 'main' | 'audio' | 'subtitles' | 'subtitleSize' | 'subtitleDelay' | 'speed'

type SubtitleSize = 'small' | 'medium' | 'large' | 'xlarge'

const SUBTITLE_SIZES: { value: SubtitleSize; label: string }[] = [
    { value: 'small', label: 'Small' },
    { value: 'medium', label: 'Medium' },
    { value: 'large', label: 'Large' },
    { value: 'xlarge', label: 'Extra large' },
]

const SHORTCUTS: { keys: string[]; label: string }[] = [
    { keys: ['Space', 'K'], label: 'Play / Pause' },
    { keys: ['←'], label: 'Rewind 10s' },
    { keys: ['Shift', '←'], label: 'Rewind 30s' },
    { keys: ['→'], label: 'Forward 10s' },
    { keys: ['Shift', '→'], label: 'Forward 30s' },
    { keys: ['↑'], label: 'Volume up' },
    { keys: ['↓'], label: 'Volume down' },
    { keys: ['M'], label: 'Mute' },
    { keys: ['F'], label: 'Fullscreen' },
    { keys: ['I'], label: 'Picture in Picture' },
    { keys: ['G'], label: 'Subtitles earlier' },
    { keys: ['H'], label: 'Subtitles later' },
    { keys: ['N'], label: 'Next video' },
    { keys: ['P'], label: 'Previous video' },
    { keys: ['?'], label: 'Show shortcuts' },
    { keys: ['Esc'], label: 'Close player' },
]

const STORAGE_KEYS = {
    playbackRate: 'kino_preferred_speed',
    subtitle: 'kino_preferred_subtitle_language',
    audio: 'kino_preferred_audio_language',
    subtitleSize: 'kino_subtitle_size'
}

const getStoredValue = (key: string) => {
    if (typeof window === 'undefined') return null
    return window.localStorage.getItem(key)
}

const setStoredValue = (key: string, value: string) => {
    if (typeof window === 'undefined') return
    window.localStorage.setItem(key, value)
}

const removeStoredValue = (key: string) => {
    if (typeof window === 'undefined') return
    window.localStorage.removeItem(key)
}

interface PlaybackInfo {
    mode: 'direct' | 'transcode'
    duration: number
    copyVideo: boolean
    /** Converted as HLS (see electron/lib/hls.ts) rather than as one progressive stream. */
    hls: boolean
    reason: string | null
}

const CONVERSION_ERROR = 'Kino couldn’t convert this video for playback.'

interface ActiveSubtitle {
    /** Id of the track in the subtitle list (see electron/lib/subtitles.ts). */
    trackId: string
    /** Text subtitles, converted to WebVTT and shown through a <track>. */
    vtt?: string
    /** Styled subtitles (ASS/SSA: fonts, colours, positioned signs), drawn over the video by libass. */
    ass?: string
    /** URLs of the fonts attached to the video, which styled subtitles are written for. */
    fonts?: string[]
    /** PGS image subtitles (.sup), drawn onto a canvas over the video by libpgs. */
    pgs?: ArrayBuffer
    label: string
    language: string
}

/** A subtitle track the player offers: inside the video, or a subtitle file beside it. */
interface SubtitleTrack {
    id: string
    label: string
    language: string
    codec: string
    format: 'vtt' | 'ass' | 'pgs'
    isForced: boolean
    external: boolean
    mode: 'showing' | 'hidden'
}

type SubtitlePayload =
    | { format: 'vtt', text: string }
    | { format: 'ass', text: string, fonts: string[] }
    | { format: 'pgs', bytes: Uint8Array }

const SUBTITLE_DELAY_STEP = 0.1

const formatSubtitleDelay = (delay: number) => {
    if (Math.abs(delay) < 0.05) return 'None'
    return `${Math.abs(delay).toFixed(1)}s ${delay > 0 ? 'later' : 'earlier'}`
}

const CHANNEL_LAYOUTS: Record<number, string> = { 1: 'Mono', 2: 'Stereo', 6: '5.1', 7: '6.1', 8: '7.1' }

const describeAudioTrack = (track: AudioTrack, position: number) => {
    const name = `${track.label || `Track ${position + 1}`}${track.language && track.language !== 'und' ? ` (${track.language})` : ''}`
    const details = [
        track.channels ? CHANNEL_LAYOUTS[track.channels] ?? `${track.channels} ch` : null,
        track.codec && track.codec !== 'unknown' ? track.codec.toUpperCase() : null,
    ].filter(Boolean).join(' · ')
    return { name, details }
}

const VTT_TIMESTAMP = /(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})/g

const formatVttTimestamp = (seconds: number) => {
    const totalMs = Math.max(0, Math.round(seconds * 1000))
    const h = Math.floor(totalMs / 3600000)
    const m = Math.floor((totalMs % 3600000) / 60000)
    const s = Math.floor((totalMs % 60000) / 1000)
    const ms = totalMs % 1000
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`
}

/**
 * Shift every cue earlier by offsetSeconds (later when negative), so cues line up with a stream that
 * starts mid-file, or with a subtitle delay the viewer has set.
 */
const shiftVttCues = (vtt: string, offsetSeconds: number) => {
    if (offsetSeconds === 0) return vtt
    return vtt
        .split('\n')
        .map(line => {
            if (!line.includes('-->')) return line
            return line.replace(VTT_TIMESTAMP, (_match, h, m, sec, ms) => {
                const value = Number(h ?? 0) * 3600 + Number(m) * 60 + Number(sec) + Number(ms) / 1000
                return formatVttTimestamp(value - offsetSeconds)
            })
        })
        .join('\n')
}

export function VideoPlayer({ movie, onClose, onNext, onPrevious, hasNext, hasPrevious, disableProgress, startMode = 'prompt' }: VideoPlayerProps) {
    const videoRef = useRef<HTMLVideoElement>(null)
    const containerRef = useRef<HTMLDivElement>(null)
    const controlsTimeoutRef = useRef<NodeJS.Timeout>()
    const bufferingTimeoutRef = useRef<NodeJS.Timeout>()
    const lastUiTimeRef = useRef(0)
    const subtitleObjectUrlRef = useRef<string | null>(null)
    const pgsRendererRef = useRef<PgsRenderer | null>(null)
    const assRendererRef = useRef<JASSUB | null>(null)
    // For callbacks that outlive a render (the player stays mounted across episodes).
    const moviePathRef = useRef(movie.file_path)
    moviePathRef.current = movie.file_path
    // Seconds the subtitles are shown later (negative: earlier) than their own timing says.
    const subtitleDelayRef = useRef(0)
    const pgsCanvasRef = useRef<HTMLCanvasElement>(null)
    const pendingSeekTimeRef = useRef<number | null>(null)
    const isScrubbingRef = useRef(false)
    const suppressBufferingUntilRef = useRef(0)
    const volumeOsdTimeoutRef = useRef<NodeJS.Timeout>()
    // Effective volume for rapid key repeats, which fire faster than React re-renders.
    const effectiveVolumeRef = useRef(1)
    // Only the first movie honours startMode; next/previous episodes use the normal prompt.
    const startModeRef = useRef(startMode)
    // Progressive converted streams (see electron/lib/streaming.ts) restart at the seek position, so
    // the element's currentTime is relative to streamOffsetRef. Direct and HLS playback use offset 0.
    const isProgressiveRef = useRef(false)
    // Set while a converted video plays through hls.js; it owns the element's source.
    const hlsRef = useRef<Hls | null>(null)
    const streamOffsetRef = useRef(0)
    const audioStreamIndexRef = useRef<number | null>(null)
    // Incremented per converted-stream start, so a slow start that was superseded is dropped.
    const streamRequestRef = useRef(0)
    // True while a new converted stream's start is being resolved; the old stream's time updates are stale.
    const streamStartPendingRef = useRef(false)
    const activeSubtitleRef = useRef<ActiveSubtitle | null>(null)
    /** Bumped on every subtitle change, so a slow extraction can't override a newer choice. */
    const subtitleRequestRef = useRef(0)
    // Direct playback: position to seek to once metadata has loaded (resume point).
    const pendingStartTimeRef = useRef(0)
    // While a new stream loads the element reports paused, so remember whether playback should
    // continue once it's ready (null = no stream load pending).
    const pendingPlayIntentRef = useRef<boolean | null>(null)
    const tracksLoadedForMovieRef = useRef<number | null>(null)
    // Incremented when a movie starts loading or the player closes, so stale async work is dropped.
    const playbackSessionRef = useRef(0)
    // Set while falling back to conversion after a playback error, so one error moves one step.
    const fallbackPendingRef = useRef(false)

    // State
    const [isPlaying, setIsPlaying] = useState(true)
    const [currentTime, setCurrentTime] = useState(0)
    const [duration, setDuration] = useState(0)
    const durationRef = useRef(0)
    durationRef.current = duration
    const [volume, setVolume] = useState(1)
    const [isMuted, setIsMuted] = useState(false)
    const [isFullscreen, setIsFullscreen] = useState(false)
    const [isPictureInPicture, setIsPictureInPicture] = useState(false)
    const [isPictureInPictureSupported, setIsPictureInPictureSupported] = useState(false)
    const [showControls, setShowControls] = useState(true)
    const [playbackRate, setPlaybackRate] = useState(() => {
        const storedValue = getStoredValue(STORAGE_KEYS.playbackRate)
        const parsed = storedValue ? parseFloat(storedValue) : NaN
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 1
    })
    const [audioTracks, setAudioTracks] = useState<AudioTrack[]>([])
    const [textTracks, setTextTracks] = useState<SubtitleTrack[]>([])
    const [subtitleDelay, setSubtitleDelay] = useState(0)
    const [loadingSubtitleIndex, setLoadingSubtitleIndex] = useState<number | null>(null)
    const [playbackInfo, setPlaybackInfo] = useState<PlaybackInfo | null>(null)
    const [videoSrc, setVideoSrc] = useState<string | undefined>(undefined)
    // hls.js sets the element's source itself, so videoSrc stays empty during HLS playback.
    const [isHlsAttached, setIsHlsAttached] = useState(false)
    const [autoPlayEnabled, setAutoPlayEnabled] = useState(true)
    const [playbackError, setPlaybackError] = useState<string | null>(null)

    // Settings Menu State
    const [showSettings, setShowSettings] = useState(false)
    const [settingsTab, setSettingsTab] = useState<SettingsTab>('main')

    const [savedProgress, setSavedProgress] = useState<number | null>(null)
    const [showResumePrompt, setShowResumePrompt] = useState(false)
    const [isBuffering, setIsBuffering] = useState(false)
    const [hoverTime, setHoverTime] = useState<number | null>(null)
    const [hoverPosition, setHoverPosition] = useState<number | null>(null)
    const [clickFeedback, setClickFeedback] = useState<'play' | 'pause' | 'forward' | 'rewind' | null>(null)

    // Time Display State
    const [showRemainingTime, setShowRemainingTime] = useState(false)
    const [isScrubbing, setIsScrubbing] = useState(false)

    // Up Next Overlay State
    const [showUpNext, setShowUpNext] = useState(false)

    const [showShortcuts, setShowShortcuts] = useState(false)
    const [showVolumeOsd, setShowVolumeOsd] = useState(false)
    const [subtitleSize, setSubtitleSize] = useState<SubtitleSize>(() => {
        const stored = getStoredValue(STORAGE_KEYS.subtitleSize)
        return SUBTITLE_SIZES.some(s => s.value === stored) ? stored as SubtitleSize : 'medium'
    })

    const releaseSubtitleRendering = useCallback(() => {
        if (subtitleObjectUrlRef.current) {
            URL.revokeObjectURL(subtitleObjectUrlRef.current)
            subtitleObjectUrlRef.current = null
        }
        pgsRendererRef.current?.dispose()
        pgsRendererRef.current = null
        // Stops the renderer's worker and removes the canvas it added after the video
        void assRendererRef.current?.destroy().catch(() => undefined)
        assRendererRef.current = null
        // The canvas belongs to the player, so dispose() leaves the last subtitle drawn on it
        const canvas = pgsCanvasRef.current
        canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
    }, [])

    const clearBufferingTimeout = useCallback(() => {
        if (bufferingTimeoutRef.current) {
            clearTimeout(bufferingTimeoutRef.current)
            bufferingTimeoutRef.current = undefined
        }
    }, [])

    const hideBufferingIndicator = useCallback(() => {
        clearBufferingTimeout()
        setIsBuffering(false)
    }, [clearBufferingTimeout])

    /** Position in the movie (seconds), accounting for converted streams that start mid-file. */
    const getAbsoluteTime = useCallback(() => {
        const video = videoRef.current
        if (!video) return 0
        return (isProgressiveRef.current ? streamOffsetRef.current : 0) + video.currentTime
    }, [])

    const buildStreamUrl = useCallback((start: number, audioStreamIndex: number | null) => {
        const params = new URLSearchParams({
            path: movie.file_path,
            start: start.toFixed(3),
            audio: audioStreamIndex === null ? '' : String(audioStreamIndex),
        })
        return `kino-stream://play/?${params.toString()}`
    }, [movie.file_path])

    /** (Re)attach the selected subtitle, shifted to match the current stream offset. */
    const attachActiveSubtitle = useCallback(() => {
        const video = videoRef.current
        const subtitle = activeSubtitleRef.current
        if (!video) return

        video.querySelectorAll('track').forEach(t => t.remove())
        releaseSubtitleRendering()
        if (!subtitle) return

        // Subtitle time = the element's time + this. Converted streams start mid-file (their clock
        // starts at 0 there), and a delay set by the viewer moves the subtitles later.
        const offset = (isProgressiveRef.current ? streamOffsetRef.current : 0) - subtitleDelayRef.current
        if (subtitle.ass) {
            try {
                const renderer = new JASSUB({
                    video,
                    subContent: subtitle.ass,
                    fonts: subtitle.fonts ?? [],
                    timeOffset: offset,
                })
                assRendererRef.current = renderer
                renderer.ready.catch(err => {
                    if (assRendererRef.current === renderer) void showAssAsPlainText(subtitle, err)
                })
            } catch (err) {
                void showAssAsPlainText(subtitle, err)
            }
            return
        }
        if (subtitle.pgs) {
            if (!pgsCanvasRef.current) return
            // Main-thread mode needs no worker script, which a packaged app loading from file:// can't always start.
            // It also keeps the canvas usable across renderers (a worker would take it over with transferControlToOffscreen).
            const renderer = new PgsRenderer({
                video,
                canvas: pgsCanvasRef.current,
                mode: 'mainThread' as PgsRendererMode,
                timeOffset: offset,
            })
            renderer.loadFromBuffer(subtitle.pgs).catch(err => console.error('Failed to load PGS subtitle:', err))
            pgsRendererRef.current = renderer
            return
        }
        if (!subtitle.vtt) return

        const url = URL.createObjectURL(new Blob([shiftVttCues(subtitle.vtt, offset)], { type: 'text/vtt' }))
        const trackEl = document.createElement('track')
        trackEl.kind = 'subtitles'
        trackEl.label = subtitle.label
        trackEl.srclang = subtitle.language === 'und' ? '' : subtitle.language
        trackEl.src = url
        trackEl.default = true
        video.appendChild(trackEl)
        subtitleObjectUrlRef.current = url

        setTimeout(() => {
            if (trackEl.track) {
                trackEl.track.mode = 'showing'
            }
        }, 100)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [releaseSubtitleRendering])

    /** The styled renderer couldn't start (no worker or WebAssembly): show the same track as plain text. */
    const showAssAsPlainText = async (subtitle: ActiveSubtitle, reason: unknown) => {
        console.error('Styled subtitles unavailable, showing them as plain text:', reason)
        try {
            const payload: SubtitlePayload = await window.ipcRenderer.invoke('media:get-subtitle', moviePathRef.current, subtitle.trackId, true)
            if (activeSubtitleRef.current !== subtitle || payload.format !== 'vtt') return
            activeSubtitleRef.current = { trackId: subtitle.trackId, vtt: payload.text, label: subtitle.label, language: subtitle.language }
            attachActiveSubtitle()
        } catch (err) {
            console.error('Failed to load subtitle as plain text:', err)
        }
    }

    /** Show subtitles `delay` seconds later than their own timing (earlier when negative). */
    const changeSubtitleDelay = (delay: number) => {
        const rounded = Math.round(delay * 10) / 10
        subtitleDelayRef.current = rounded
        setSubtitleDelay(rounded)
        const offset = (isProgressiveRef.current ? streamOffsetRef.current : 0) - rounded
        // The image and styled renderers take a new offset as they run; text cues are rebuilt.
        if (assRendererRef.current) assRendererRef.current.timeOffset = offset
        else if (pgsRendererRef.current) pgsRendererRef.current.timeOffset = offset
        else if (activeSubtitleRef.current) attachActiveSubtitle()
    }

    /** Whether the user expects playback to be running (true while a paused-looking stream is loading). */
    const isPlaybackIntended = useCallback(() => {
        return pendingPlayIntentRef.current ?? !(videoRef.current?.paused ?? true)
    }, [])

    /** Where a converted stream asked to start at `time` really begins (copied video starts on a keyframe). */
    const resolveStreamStart = useCallback(async (time: number) => {
        try {
            const start = Number(await window.ipcRenderer.invoke('media:resolve-stream-start', movie.file_path, time))
            return Number.isFinite(start) ? start : time
        } catch (err) {
            console.error('Failed to resolve stream start:', err)
            return time
        }
    }, [movie.file_path])

    /** Converted playback: start a new stream at `time` (seconds into the movie). */
    const startStreamAt = useCallback(async (time: number, play: boolean) => {
        const request = ++streamRequestRef.current
        const requested = Math.max(0, time)
        streamStartPendingRef.current = true
        pendingPlayIntentRef.current = play
        setAutoPlayEnabled(play)
        setPlaybackError(null)
        lastUiTimeRef.current = requested
        setCurrentTime(requested)

        const start = await resolveStreamStart(requested)
        // A later seek superseded this one while the start was being resolved.
        if (request !== streamRequestRef.current) return

        streamStartPendingRef.current = false
        streamOffsetRef.current = start
        setVideoSrc(buildStreamUrl(start, audioStreamIndexRef.current))
        lastUiTimeRef.current = start
        setCurrentTime(start)
        if (activeSubtitleRef.current) attachActiveSubtitle()
    }, [attachActiveSubtitle, buildStreamUrl, resolveStreamStart])

    const destroyHls = useCallback(() => {
        hlsRef.current?.destroy()
        hlsRef.current = null
        setIsHlsAttached(false)
    }, [])

    /** HLS playback: (re)load the converted movie, starting at `time` (seconds). */
    const startHlsAt = useCallback((time: number, play: boolean) => {
        const video = videoRef.current
        if (!video) return
        destroyHls()
        pendingPlayIntentRef.current = play
        setAutoPlayEnabled(play)
        setPlaybackError(null)

        const hls = new Hls({
            startPosition: time,
            // Converted segments stay on disk for the session, so the player needn't hold everything
            // it has played in memory as well; seeking back further than this reloads from disk.
            backBufferLength: 60,
            // Segments are produced on demand, so a segment after a seek can take a few seconds to arrive.
            fragLoadPolicy: {
                default: {
                    maxTimeToFirstByteMs: 30000,
                    maxLoadTimeMs: 120000,
                    timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
                    errorRetry: { maxNumRetry: 3, retryDelayMs: 500, maxRetryDelayMs: 2000 },
                },
            },
        })
        let recoveredMediaError = false
        hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data.fatal) return
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recoveredMediaError) {
                recoveredMediaError = true
                hls.recoverMediaError()
                return
            }
            console.error('HLS playback error:', data.type, data.details)
            hideBufferingIndicator()
            setPlaybackError(CONVERSION_ERROR)
        })
        const params = new URLSearchParams({
            path: movie.file_path,
            start: time.toFixed(3),
            audio: audioStreamIndexRef.current === null ? '' : String(audioStreamIndexRef.current),
        })
        hls.loadSource(`kino-stream://hls/index.m3u8?${params.toString()}`)
        hls.attachMedia(video)
        hlsRef.current = hls
        setIsHlsAttached(true)
        lastUiTimeRef.current = time
        setCurrentTime(time)
    }, [destroyHls, hideBufferingIndicator, movie.file_path])

    /** Load `info`'s playback mode at `startAt` seconds; `play` false leaves it paused (resume prompt). */
    const beginPlayback = useCallback(async (info: PlaybackInfo, startAt: number, play: boolean, isCurrent: () => boolean) => {
        const useHls = info.mode === 'transcode' && info.hls && Hls.isSupported()
        isProgressiveRef.current = info.mode === 'transcode' && !useHls
        streamRequestRef.current++
        streamStartPendingRef.current = false
        streamOffsetRef.current = 0
        pendingStartTimeRef.current = 0
        // The element reports paused until this has loaded; switching to the preferred audio track
        // before then restarts the stream and needs to know whether it should be playing.
        pendingPlayIntentRef.current = play
        setPlaybackInfo(info)
        if (info.duration > 0) setDuration(info.duration)
        setAutoPlayEnabled(play)
        lastUiTimeRef.current = startAt
        setCurrentTime(startAt)

        if (useHls) {
            startHlsAt(startAt, play)
        } else if (info.mode === 'transcode') {
            const streamStart = startAt > 0 ? await resolveStreamStart(startAt) : 0
            if (!isCurrent()) return
            streamOffsetRef.current = streamStart
            lastUiTimeRef.current = streamStart
            setCurrentTime(streamStart)
            setVideoSrc(buildStreamUrl(streamStart, audioStreamIndexRef.current))
        } else {
            pendingStartTimeRef.current = startAt
            setVideoSrc(`media://${encodeURIComponent(movie.file_path)}`)
        }
    }, [buildStreamUrl, movie.file_path, resolveStreamStart, startHlsAt])

    /** Restart a converted video at `time`, e.g. with a different audio track. */
    const restartConversionAt = useCallback((time: number, play: boolean) => {
        if (hlsRef.current) startHlsAt(time, play)
        else void startStreamAt(time, play)
    }, [startHlsAt, startStreamAt])

    const performSeek = useCallback((time: number) => {
        const video = videoRef.current
        if (!video || !Number.isFinite(time)) return

        const clampedTime = duration > 0 ? Math.max(0, Math.min(time, duration)) : Math.max(0, time)
        const seekableVideo = video as HTMLVideoElement & { fastSeek?: (seekTime: number) => void }

        // Treat user seeks as expected stalls; don't flash the spinner immediately.
        suppressBufferingUntilRef.current = Date.now() + 400
        hideBufferingIndicator()

        if (isProgressiveRef.current) {
            // A converted stream can only seek within what has already arrived; anything else
            // restarts the conversion at the target position.
            const relative = clampedTime - streamOffsetRef.current
            const { buffered } = video
            let isBuffered = false
            for (let i = 0; i < buffered.length; i++) {
                if (relative >= buffered.start(i) - 0.5 && relative <= buffered.end(i)) {
                    isBuffered = true
                    break
                }
            }
            if (isBuffered) {
                video.currentTime = Math.max(0, relative)
                pendingSeekTimeRef.current = clampedTime
                lastUiTimeRef.current = clampedTime
                setCurrentTime(clampedTime)
            } else {
                pendingSeekTimeRef.current = clampedTime
                void startStreamAt(clampedTime, isPlaybackIntended())
            }
            return
        }

        try {
            if (typeof seekableVideo.fastSeek === 'function') {
                seekableVideo.fastSeek(clampedTime)
            } else {
                video.currentTime = clampedTime
            }
        } catch {
            video.currentTime = clampedTime
        }

        pendingSeekTimeRef.current = clampedTime
        lastUiTimeRef.current = clampedTime
        setCurrentTime(clampedTime)
    }, [duration, hideBufferingIndicator, startStreamAt, isPlaybackIntended])

    // Initialize volume from localStorage
    useEffect(() => {
        const savedVolume = localStorage.getItem('kino_volume')
        if (savedVolume !== null) {
            // Older builds could save values above 1; the media element throws on those.
            const parsed = parseFloat(savedVolume)
            const vol = Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 1
            setVolume(vol)
            setIsMuted(vol === 0)
            if (videoRef.current) {
                videoRef.current.volume = vol
                videoRef.current.muted = vol === 0
            }
        }
    }, [])

    // Picture-in-Picture support and state tracking
    useEffect(() => {
        setIsPictureInPictureSupported(!!document.pictureInPictureEnabled)
    }, [])

    useEffect(() => {
        const video = videoRef.current
        if (!video) return

        const handleEnter = () => setIsPictureInPicture(true)
        const handleLeave = () => setIsPictureInPicture(false)

        video.addEventListener('enterpictureinpicture', handleEnter)
        video.addEventListener('leavepictureinpicture', handleLeave)

        return () => {
            video.removeEventListener('enterpictureinpicture', handleEnter)
            video.removeEventListener('leavepictureinpicture', handleLeave)
        }
    }, [])

    useEffect(() => {
        return () => {
            if (document.pictureInPictureElement) {
                document.exitPictureInPicture().catch(() => undefined)
            }
            clearBufferingTimeout()
            releaseSubtitleRendering()
        }
    }, [clearBufferingTimeout, releaseSubtitleRendering])

    // Helper: Format time (seconds -> MM:SS)
    const formatTime = (time: number) => {
        const isNegative = time < 0
        const absoluteTime = Math.abs(time)
        const minutes = Math.floor(absoluteTime / 60)
        const seconds = Math.floor(absoluteTime % 60)
        return `${isNegative ? '-' : ''}${minutes}:${seconds.toString().padStart(2, '0')}`
    }

    // Controls Visibility Logic
    const showControlsHandler = useCallback(() => {
        setShowControls(true)
        if (controlsTimeoutRef.current) {
            clearTimeout(controlsTimeoutRef.current)
        }
        if (isPlaying && !showSettings) { // Don't hide if settings menu is open
            controlsTimeoutRef.current = setTimeout(() => {
                setShowControls(false)
            }, 3000)
        }
    }, [isPlaying, showSettings])

    useEffect(() => {
        if (!isPlaying || showSettings) {
            setShowControls(true)
            if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current)
        } else {
            showControlsHandler()
        }
    }, [isPlaying, showSettings, showControlsHandler])

    // Load source: decide between direct playback and on-the-fly conversion, and where to start.
    useEffect(() => {
        let cancelled = false
        playbackSessionRef.current++
        fallbackPendingRef.current = false
        // A seek still being resolved belongs to the previous movie; don't let it load that one again.
        streamRequestRef.current++
        streamStartPendingRef.current = false

        const init = async () => {
            if (hlsRef.current || isProgressiveRef.current) {
                // Switching away from a converted video (next/previous episode); stop its encoder.
                void window.ipcRenderer.invoke('media:stop-streams').catch(() => undefined)
            }
            destroyHls()
            // Removing src alone leaves the previous movie loaded and playing until the next one is
            // ready, and its position would be taken for the new movie's. load() empties the element.
            const video = videoRef.current
            if (video) {
                video.removeAttribute('src')
                video.load()
            }
            isProgressiveRef.current = false
            streamOffsetRef.current = 0
            setPlaybackError(null)
            setPlaybackInfo(null)
            setVideoSrc(undefined)

            let info: PlaybackInfo = { mode: 'direct', duration: 0, copyVideo: true, hls: false, reason: null }
            try {
                info = await window.ipcRenderer.invoke('media:get-playback-info', movie.file_path)
            } catch (err) {
                console.error('Failed to probe media, trying direct playback:', err)
            }

            let progress = 0
            if (!disableProgress) {
                try {
                    progress = Number(await window.ipcRenderer.invoke('db:get-playback-progress', movie.id)) || 0
                } catch (err) {
                    console.error('Failed to load playback progress:', err)
                }
            }
            if (cancelled) return

            const mode = startModeRef.current
            startModeRef.current = 'prompt'
            // Only resume if watched more than 5 seconds
            const startAt = progress > 5 && mode !== 'restart' ? progress : 0
            const showPrompt = startAt > 0 && mode === 'prompt'

            audioStreamIndexRef.current = null
            if (showPrompt) {
                // Show the frame where the user left off, paused, behind the prompt
                setSavedProgress(progress)
                setShowResumePrompt(true)
                setIsPlaying(false)
            }
            await beginPlayback(info, startAt, !showPrompt, () => !cancelled)
        }

        void init()
        return () => {
            cancelled = true
        }
    }, [movie.id, movie.file_path, disableProgress, beginPlayback, destroyHls])

    // Stop any running conversion when the player closes
    useEffect(() => {
        return () => {
            playbackSessionRef.current++
            destroyHls()
            void window.ipcRenderer.invoke('media:stop-streams').catch(() => undefined)
        }
    }, [destroyHls])

    useEffect(() => {
        lastUiTimeRef.current = 0
        setCurrentTime(0)
        setDuration(0)
        setSavedProgress(null)
        setShowResumePrompt(false)
        setAudioTracks([])
        setTextTracks([])
        subtitleRequestRef.current++
        setLoadingSubtitleIndex(null)
        activeSubtitleRef.current = null
        subtitleDelayRef.current = 0
        setSubtitleDelay(0)
        tracksLoadedForMovieRef.current = null
        releaseSubtitleRendering()
        if (videoRef.current) {
            const existingTracks = videoRef.current.querySelectorAll('track')
            existingTracks.forEach(t => {
                if (t.track) {
                    t.track.mode = 'disabled'
                }
                t.remove()
            })

            const textTrackList = videoRef.current.textTracks
            for (let i = 0; i < textTrackList.length; i++) {
                textTrackList[i].mode = 'disabled'
            }
        }
    }, [movie.id, releaseSubtitleRendering])

    useEffect(() => {
        if (videoRef.current) {
            // Loading a new source resets playbackRate to defaultPlaybackRate, so set both.
            videoRef.current.defaultPlaybackRate = playbackRate
            videoRef.current.playbackRate = playbackRate
        }
    }, [movie.id, playbackRate, videoSrc])

    // Save progress periodically
    useEffect(() => {
        const interval = setInterval(() => {
            if (disableProgress) return
            if (isPlaying && videoRef.current) {
                const time = getAbsoluteTime()
                if (time > 5 && duration > 0 && time < duration - 10) { // Don't save if at start or very end
                    window.ipcRenderer.invoke('db:update-playback-progress', movie.id, time, duration)
                }
            }
        }, 5000)

        return () => clearInterval(interval)
    }, [isPlaying, movie.id, duration, disableProgress, getAbsoluteTime])

    // Save the outgoing movie's position when switching to another one. This must only run on a switch:
    // the duration is read from a ref, since re-running when it resets would save the previous
    // movie's position under the new movie's id.
    useEffect(() => {
        return () => {
            if (disableProgress) return
            if (videoRef.current) {
                const time = getAbsoluteTime()
                if (time > 5) {
                    window.ipcRenderer.invoke('db:update-playback-progress', movie.id, time, durationRef.current)
                }
            }
        }
    }, [movie.id, disableProgress, getAbsoluteTime])

    // Show up next overlay when video is 90% complete
    useEffect(() => {
        if (duration > 0 && currentTime > 0) {
            const progress = currentTime / duration
            if (progress >= 0.9 && (hasNext || hasPrevious)) {
                setShowUpNext(true)
            } else {
                setShowUpNext(false)
            }
        }
    }, [currentTime, duration, hasNext, hasPrevious])

    const handleTimeUpdate = useCallback(() => {
        const video = videoRef.current
        if (!video) return
        if (isScrubbingRef.current || streamStartPendingRef.current) return

        const time = getAbsoluteTime()
        const prev = lastUiTimeRef.current
        const nearEnd = duration > 0 && duration - time < 0.25
        // Each update re-renders the player. The progress bar needs that 4 times a second while it's
        // visible; with the controls hidden once a second is enough (it drives the Up Next prompt).
        const step = showControls ? 0.25 : 1
        if (Math.abs(time - prev) >= step || time === 0 || nearEnd) {
            lastUiTimeRef.current = time
            setCurrentTime(time)
        }
    }, [duration, getAbsoluteTime, showControls])

    // Video Actions
    const togglePlay = () => {
        // An explicit play/pause overrides whatever a pending stream load intended.
        pendingPlayIntentRef.current = null
        setAutoPlayEnabled(true)
        if (videoRef.current) {
            if (videoRef.current.paused) {
                videoRef.current.play()
                setClickFeedback('play')
            } else {
                videoRef.current.pause()
                setClickFeedback('pause')
            }
            setTimeout(() => setClickFeedback(null), 500)
        }
    }

    const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
        const time = parseFloat(e.target.value)
        if (!Number.isFinite(time)) return

        pendingSeekTimeRef.current = time
        lastUiTimeRef.current = time
        setCurrentTime(time)

        // Keyboard adjustments on the range input should still seek immediately.
        if (!isScrubbingRef.current) {
            performSeek(time)
        }
    }

    const beginScrubSeek = () => {
        isScrubbingRef.current = true
        setIsScrubbing(true)
        hideBufferingIndicator()
    }

    const commitScrubSeek = () => {
        if (!isScrubbingRef.current) return

        isScrubbingRef.current = false
        setIsScrubbing(false)

        if (pendingSeekTimeRef.current !== null) {
            performSeek(pendingSeekTimeRef.current)
        }
    }

    const skip = (seconds: number) => {
        if (videoRef.current) {
            performSeek(getAbsoluteTime() + seconds)
            setClickFeedback(seconds > 0 ? 'forward' : 'rewind')
            setTimeout(() => setClickFeedback(null), 500)
        }
    }

    const applyVolume = (level: number) => {
        const newVolume = Math.round(Math.min(1, Math.max(0, level)) * 100) / 100
        effectiveVolumeRef.current = newVolume
        setVolume(newVolume)
        setIsMuted(newVolume === 0)
        localStorage.setItem('kino_volume', newVolume.toString())
        if (videoRef.current) {
            videoRef.current.volume = newVolume
            videoRef.current.muted = newVolume === 0
        }
    }

    const flashVolumeOsd = () => {
        setShowVolumeOsd(true)
        if (volumeOsdTimeoutRef.current) clearTimeout(volumeOsdTimeoutRef.current)
        volumeOsdTimeoutRef.current = setTimeout(() => setShowVolumeOsd(false), 1200)
    }

    useEffect(() => {
        return () => {
            if (volumeOsdTimeoutRef.current) clearTimeout(volumeOsdTimeoutRef.current)
        }
    }, [])

    const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        applyVolume(parseFloat(e.target.value))
    }

    useEffect(() => {
        effectiveVolumeRef.current = isMuted ? 0 : volume
    }, [volume, isMuted])

    const toggleMute = () => {
        if (videoRef.current) {
            const newMutedState = !isMuted
            videoRef.current.muted = newMutedState
            setIsMuted(newMutedState)
            if (newMutedState) {
                setVolume(0)
                localStorage.setItem('kino_volume', '0')
            } else {
                setVolume(1)
                videoRef.current.volume = 1
                localStorage.setItem('kino_volume', '1')
            }
        }
    }

    const toggleFullscreen = () => {
        if (!document.fullscreenElement) {
            containerRef.current?.requestFullscreen()
            setIsFullscreen(true)
        } else {
            document.exitFullscreen()
            setIsFullscreen(false)
        }
    }

    const togglePictureInPicture = useCallback(async () => {
        if (!videoRef.current || !document.pictureInPictureEnabled) return
        try {
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture()
            } else {
                await videoRef.current.requestPictureInPicture()
            }
        } catch {
            // Ignore PiP failures (e.g., unsupported or blocked)
        }
    }, [])

    const changePlaybackRate = (rate: number) => {
        setPlaybackRate(rate)
        setStoredValue(STORAGE_KEYS.playbackRate, rate.toString())
        if (videoRef.current) {
            videoRef.current.defaultPlaybackRate = rate
            videoRef.current.playbackRate = rate
        }
        setSettingsTab('main')
    }

    const handleLoadedMetadata = async () => {
        const video = videoRef.current
        if (isProgressiveRef.current) {
            // The element only knows the length of the stream so far; use the file's real duration.
            if (playbackInfo?.duration) setDuration(playbackInfo.duration)
        } else {
            setDuration(video?.duration || 0)
            if (video && pendingStartTimeRef.current > 0) {
                video.currentTime = pendingStartTimeRef.current
                pendingStartTimeRef.current = 0
            }
        }

        // Converted streams fire loadedmetadata on every seek restart; load track lists once per movie.
        if (tracksLoadedForMovieRef.current === movie.id) return
        tracksLoadedForMovieRef.current = movie.id
        // Applying a preferred track can restart the stream, so results that arrive after switching
        // to another movie must be dropped or they would bring this one back.
        const session = playbackSessionRef.current
        const isCurrent = () => session === playbackSessionRef.current

        try {
            // Fetch metadata from backend
            const metadata = await window.ipcRenderer.invoke('media:get-metadata', movie.file_path)
            if (!isCurrent()) return
            const storedAudioLang = getStoredValue(STORAGE_KEYS.audio)
            const storedSubtitleLang = getStoredValue(STORAGE_KEYS.subtitle)

            // Set Audio Tracks
            if (metadata.audioTracks && metadata.audioTracks.length > 0) {
                const tracks: AudioTrack[] = metadata.audioTracks.map((t: any, i: number) => ({
                    id: t.index.toString(),
                    kind: 'main',
                    label: t.label,
                    language: t.language,
                    codec: t.codec,
                    channels: t.channels,
                    supported: t.supported,
                    // Playback starts on the first audio track, directly or converted
                    enabled: i === 0
                }))
                setAudioTracks(tracks)
                if (storedAudioLang) {
                    const index = tracks.findIndex((track: { language: string; label: string }) =>
                        (track.language && track.language === storedAudioLang) || (track.label && track.label === storedAudioLang)
                    )
                    if (index >= 0) {
                        setTimeout(() => { if (isCurrent()) toggleAudioTrack(index, tracks) }, 0)
                    }
                }
            }

            // Set Subtitle Tracks
            if (metadata.subtitleTracks && metadata.subtitleTracks.length > 0) {
                const tracks: SubtitleTrack[] = metadata.subtitleTracks.map((t: any) => ({
                    id: String(t.id),
                    label: t.label,
                    language: t.language,
                    codec: t.codec,
                    format: t.format,
                    isForced: t.isForced,
                    external: t.external,
                    mode: 'hidden'
                }))
                // Add to state but don't add to video yet until selected
                setTextTracks(tracks)
                if (storedSubtitleLang) {
                    const matches = (track: { language: string; label: string }) =>
                        (track.language && track.language === storedSubtitleLang) || (track.label && track.label === storedSubtitleLang)
                    // Prefer a full dialogue track over a signs/songs-only one in the same language
                    let subtitleIndex = tracks.findIndex((track: { language: string; label: string; isForced: boolean }) => !track.isForced && matches(track))
                    if (subtitleIndex < 0) subtitleIndex = tracks.findIndex(matches)
                    if (subtitleIndex >= 0) {
                        setTimeout(() => { if (isCurrent()) void toggleSubtitleTrack(subtitleIndex, tracks) }, 100)
                    }
                }
            }
        } catch (err) {
            console.error('Failed to load media metadata:', err)
        }
    }

    const toggleAudioTrack = (index: number, trackSource?: AudioTrack[]) => {
        if (isProgressiveRef.current || hlsRef.current) {
            // Converted streams carry a single audio track; switching restarts the stream with the new one.
            const trackList = trackSource ?? audioTracks
            const track = trackList[index]
            if (!track) return
            const streamIndex = Number(track.id)
            const activeIndex = audioStreamIndexRef.current ?? Number(trackList[0]?.id)
            setAudioTracks(trackList.map((t, i) => ({ ...t, enabled: i === index })))
            const audioIdentifier = track.language || track.label
            if (audioIdentifier) {
                setStoredValue(STORAGE_KEYS.audio, audioIdentifier)
            }
            if (streamIndex !== activeIndex) {
                audioStreamIndexRef.current = streamIndex
                restartConversionAt(getAbsoluteTime(), isPlaybackIntended())
            }
            setSettingsTab('main')
            return
        }

        if (videoRef.current) {
            const videoEl = videoRef.current as unknown as VideoElementWithTracks
            const wasPlaying = !videoRef.current.paused
            const currentTime = videoRef.current.currentTime
            const trackList = trackSource ?? audioTracks
            const track = trackList[index]
            if (!track) return

            setAudioTracks(trackList.map((t, i) => ({ ...t, enabled: i === index })))
            const audioIdentifier = track.language || track.label
            if (audioIdentifier) {
                setStoredValue(STORAGE_KEYS.audio, audioIdentifier)
            }
            setSettingsTab('main')
            if (track.enabled) return

            if (track.supported === false) {
                // Chromium can't decode this track (AC3, DTS, ...) and would play silence. Keep the
                // picture as it is and convert just the audio, from the current position.
                const position = getAbsoluteTime()
                const play = isPlaybackIntended()
                isProgressiveRef.current = true
                audioStreamIndexRef.current = Number(track.id)
                setPlaybackInfo(info => info && {
                    ...info, mode: 'transcode', copyVideo: true, hls: false,
                    reason: `Needs converting: audio codec ${track.codec ?? 'unknown'}`,
                })
                void startStreamAt(position, play)
                return
            }

            if (videoEl.audioTracks) {
                for (let i = 0; i < videoEl.audioTracks.length; i++) {
                    videoEl.audioTracks[i].enabled = i === index
                }
            }

            // Force a seek to the current time to ensure the media pipeline updates
            videoRef.current.currentTime = currentTime

            if (wasPlaying) {
                // Attempt to play immediately
                const playPromise = videoRef.current.play()

                if (playPromise !== undefined) {
                    playPromise.catch(error => {
                        console.log("Playback interrupted during audio switch, waiting for 'canplay'...", error)

                        // If immediate play fails (e.g. because of buffering), wait for the next 'canplay' event
                        const onCanPlay = () => {
                            if (videoRef.current) {
                                videoRef.current.play().catch(e => console.error("Retry play failed:", e))
                                videoRef.current.removeEventListener('canplay', onCanPlay)
                            }
                        }
                        videoRef.current?.addEventListener('canplay', onCanPlay)
                    })
                }
            }
        }
        setSettingsTab('main')
    }

    const toggleSubtitleTrack = async (index: number, trackSource?: SubtitleTrack[]) => {
        const trackList = trackSource ?? textTracks
        const track = trackList[index]
        if (!track) return

        // If it's already showing, hide it
        if (track.mode === 'showing') {
            disableSubtitles()
            return
        }

        // Show the choice right away: the first extraction from a file can take a few seconds.
        const request = ++subtitleRequestRef.current
        setTextTracks(trackList.map((t, i) => ({ ...t, mode: i === index ? 'showing' : 'hidden' })))
        setLoadingSubtitleIndex(index)
        setSettingsTab('main')

        try {
            const payload: SubtitlePayload = await window.ipcRenderer.invoke('media:get-subtitle', movie.file_path, track.id)
            const content: Pick<ActiveSubtitle, 'vtt' | 'ass' | 'fonts' | 'pgs'> =
                payload.format === 'pgs'
                    ? { pgs: payload.bytes.buffer.slice(payload.bytes.byteOffset, payload.bytes.byteOffset + payload.bytes.byteLength) as ArrayBuffer }
                    : payload.format === 'ass'
                        ? { ass: payload.text, fonts: payload.fonts }
                        : { vtt: payload.text }
            // A later choice (or Off) replaced this one while it loaded
            if (request !== subtitleRequestRef.current) return

            activeSubtitleRef.current = { ...content, trackId: track.id, label: track.label, language: track.language }
            attachActiveSubtitle()
            const subtitleIdentifier = track.language || track.label
            if (subtitleIdentifier) {
                setStoredValue(STORAGE_KEYS.subtitle, subtitleIdentifier)
            }
        } catch (err) {
            if (request !== subtitleRequestRef.current) return
            console.error('Failed to load subtitle:', err)
            // Put the menu back on what's actually showing
            setTextTracks(trackList)
        } finally {
            if (request === subtitleRequestRef.current) setLoadingSubtitleIndex(null)
        }
    }

    const disableSubtitles = () => {
        subtitleRequestRef.current++
        setLoadingSubtitleIndex(null)
        activeSubtitleRef.current = null
        if (videoRef.current) {
            const existingTracks = videoRef.current.querySelectorAll('track')
            existingTracks.forEach(t => t.remove())

            setTextTracks(textTracks.map(t => ({ ...t, mode: 'hidden' })))
        }
        releaseSubtitleRendering()
        removeStoredValue(STORAGE_KEYS.subtitle)
        setSettingsTab('main')
    }

    // HLS errors are handled by hls.js (startHlsAt); this covers direct playback and progressive streams.
    const handleVideoError = async () => {
        const video = videoRef.current
        const error = video?.error
        if (!video || !error || !videoSrc) return
        console.error('Video playback error:', error.code, error.message)

        // Chromium reports a codec it can't decode (or a stream that failed) as one of these. Fall back
        // one step: direct -> copy the video, convert the audio -> re-encode everything.
        const cantDecode = error.code === MediaError.MEDIA_ERR_DECODE || error.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
        const canFallBack = !!playbackInfo && (playbackInfo.mode === 'direct' || playbackInfo.copyVideo)
        if (cantDecode && canFallBack) {
            if (fallbackPendingRef.current) return
            fallbackPendingRef.current = true
            const session = playbackSessionRef.current
            const isCurrent = () => session === playbackSessionRef.current
            const position = Math.max(getAbsoluteTime(), pendingStartTimeRef.current)
            const play = isPlaying && !showResumePrompt
            if (playbackInfo.mode === 'direct') {
                // Direct playback switches audio inside the element; a converted stream needs the stream index.
                const selected = audioTracks.find(t => t.enabled)
                audioStreamIndexRef.current = selected ? Number(selected.id) : null
            }
            setVideoSrc(undefined)
            try {
                const next: PlaybackInfo | null = await window.ipcRenderer.invoke('media:force-conversion', movie.file_path)
                if (!isCurrent()) return
                if (next) {
                    await beginPlayback(next, position, play, isCurrent)
                    return
                }
            } catch (err) {
                console.error('Failed to fall back to conversion:', err)
                if (!isCurrent()) return
            } finally {
                if (isCurrent()) fallbackPendingRef.current = false
            }
        }

        hideBufferingIndicator()
        setPlaybackError(
            playbackInfo?.mode === 'transcode'
                ? CONVERSION_ERROR
                : 'This video format isn’t supported.'
        )
    }

    const handleResume = () => {
        // The source was already loaded at the saved position; just start playing.
        // Record the intent too: a converted stream that restarts now (e.g. switching to the preferred
        // audio track) reloads the element, which silently drops this play() and leaves it paused.
        pendingPlayIntentRef.current = true
        setAutoPlayEnabled(true)
        if (videoRef.current && savedProgress) {
            // Converted streams may have started at the keyframe before the saved position.
            const resumeAt = isProgressiveRef.current ? streamOffsetRef.current : savedProgress
            lastUiTimeRef.current = resumeAt
            setCurrentTime(resumeAt)
            setIsPlaying(true)
            void videoRef.current.play().catch(() => undefined)
        }
        setShowResumePrompt(false)
    }

    const handleRestart = () => {
        pendingPlayIntentRef.current = true
        setAutoPlayEnabled(true)
        if (isProgressiveRef.current || hlsRef.current) {
            // A converted stream was started at the saved position (hls.js would seek back to it), so start a new one.
            restartConversionAt(0, true)
        } else if (videoRef.current) {
            pendingStartTimeRef.current = 0
            videoRef.current.currentTime = 0
            lastUiTimeRef.current = 0
            setCurrentTime(0)
            void videoRef.current.play().catch(() => undefined)
        }
        setIsPlaying(true)
        setShowResumePrompt(false)
    }

    // Double Click Handling
    const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
        const rect = e.currentTarget.getBoundingClientRect()
        const x = e.clientX - rect.left
        const width = rect.width

        if (x < width * 0.3) {
            // Left 30% - Rewind
            skip(-10)
        } else if (x > width * 0.7) {
            // Right 30% - Forward
            skip(10)
        } else {
            // Center 40% - Fullscreen
            toggleFullscreen()
        }
    }

    // Keyboard Shortcuts
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            showControlsHandler()

            switch (e.key.toLowerCase()) {
                case ' ':
                case 'k':
                    e.preventDefault()
                    togglePlay()
                    break
                case 'arrowleft':
                    e.preventDefault()
                    skip(e.shiftKey ? -30 : -10)
                    break
                case 'arrowright':
                    e.preventDefault()
                    skip(e.shiftKey ? 30 : 10)
                    break
                case 'arrowup':
                    e.preventDefault()
                    applyVolume(effectiveVolumeRef.current + 0.1)
                    flashVolumeOsd()
                    break
                case 'arrowdown':
                    e.preventDefault()
                    applyVolume(effectiveVolumeRef.current - 0.1)
                    flashVolumeOsd()
                    break
                case 'f':
                    toggleFullscreen()
                    break
                case 'm':
                    toggleMute()
                    flashVolumeOsd()
                    break
                case '?':
                    e.preventDefault()
                    setShowShortcuts(v => !v)
                    break
                case 'i':
                    togglePictureInPicture()
                    break
                case 'g':
                    changeSubtitleDelay(subtitleDelayRef.current - SUBTITLE_DELAY_STEP)
                    break
                case 'h':
                    changeSubtitleDelay(subtitleDelayRef.current + SUBTITLE_DELAY_STEP)
                    break
                case 'escape':
                    if (showShortcuts) {
                        setShowShortcuts(false)
                    } else if (document.fullscreenElement) {
                        document.exitFullscreen()
                        setIsFullscreen(false)
                    } else if (showSettings) {
                        setShowSettings(false)
                    } else {
                        onClose()
                    }
                    break
                case 'n':
                    if (hasNext && onNext) {
                        onNext()
                    }
                    break
                case 'p':
                    if (hasPrevious && onPrevious) {
                        onPrevious()
                    }
                    break
            }
        }

        window.addEventListener('keydown', handleKeyDown)
        return () => window.removeEventListener('keydown', handleKeyDown)
    }, [onClose, volume, isMuted, showControlsHandler, showSettings, showShortcuts, togglePictureInPicture, hasNext, hasPrevious, onNext, onPrevious])

    // Settings Menu Content
    const renderSettingsContent = () => {
        switch (settingsTab) {
            case 'main':
                return (
                    <div className="flex flex-col gap-1 min-w-[240px]">
                        <button
                            onClick={() => setSettingsTab('audio')}
                            className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                        >
                            <div className="flex items-center gap-2">
                                <Languages className="w-4 h-4" />
                                <span>Audio</span>
                            </div>
                            <div className="flex items-center gap-1 text-white/50 text-xs">
                                <span>{audioTracks.find(t => t.enabled)?.label || 'Default'}</span>
                                <ChevronLeft className="w-4 h-4 rotate-180" />
                            </div>
                        </button>
                        <button
                            onClick={() => {
                                setSettingsTab('subtitles')
                                // Get the tracks ready while the user picks one
                                void window.ipcRenderer.invoke('media:prefetch-subtitles', movie.file_path).catch(() => undefined)
                            }}
                            className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                        >
                            <div className="flex items-center gap-2">
                                <MessageSquare className="w-4 h-4" />
                                <span>Subtitles</span>
                            </div>
                            <div className="flex items-center gap-1 text-white/50 text-xs">
                                {loadingSubtitleIndex !== null && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                <span>{textTracks.find(t => t.mode === 'showing')?.label || 'Off'}</span>
                                <ChevronLeft className="w-4 h-4 rotate-180" />
                            </div>
                        </button>
                        <button
                            onClick={() => setSettingsTab('subtitleSize')}
                            className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                        >
                            <div className="flex items-center gap-2">
                                <Type className="w-4 h-4" />
                                <span>Subtitle size</span>
                            </div>
                            <div className="flex items-center gap-1 text-white/50 text-xs">
                                <span>{SUBTITLE_SIZES.find(s => s.value === subtitleSize)?.label}</span>
                                <ChevronLeft className="w-4 h-4 rotate-180" />
                            </div>
                        </button>
                        <button
                            onClick={() => setSettingsTab('subtitleDelay')}
                            className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                        >
                            <div className="flex items-center gap-2">
                                <Timer className="w-4 h-4" />
                                <span>Subtitle delay</span>
                            </div>
                            <div className="flex items-center gap-1 text-white/50 text-xs">
                                <span>{formatSubtitleDelay(subtitleDelay)}</span>
                                <ChevronLeft className="w-4 h-4 rotate-180" />
                            </div>
                        </button>
                        <button
                            onClick={() => setSettingsTab('speed')}
                            className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                        >
                            <div className="flex items-center gap-2">
                                <Gauge className="w-4 h-4" />
                                <span>Speed</span>
                            </div>
                            <div className="flex items-center gap-1 text-white/50 text-xs">
                                <span>{playbackRate}x</span>
                                <ChevronLeft className="w-4 h-4 rotate-180" />
                            </div>
                        </button>
                        <button
                            onClick={() => {
                                setShowSettings(false)
                                setShowShortcuts(true)
                            }}
                            className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                        >
                            <div className="flex items-center gap-2">
                                <Keyboard className="w-4 h-4" />
                                <span>Keyboard shortcuts</span>
                            </div>
                            <span className="font-mono text-xs text-white/50 bg-white/10 px-1.5 rounded">?</span>
                        </button>
                    </div>
                )
            case 'audio':
                return (
                    <div className="flex flex-col gap-1 min-w-[240px]">
                        <button
                            onClick={() => setSettingsTab('main')}
                            className="flex items-center gap-2 px-3 py-2 mb-2 rounded hover:bg-white/10 text-sm text-white/70 hover:text-white transition-colors border-b border-white/10"
                        >
                            <ChevronLeft className="w-4 h-4" />
                            <span>Back</span>
                        </button>
                        {audioTracks.length === 0 && (
                            <div className="px-3 py-2 text-sm text-white/50">No audio tracks available</div>
                        )}
                        {audioTracks.map((track, i) => (
                            <button
                                key={i}
                                onClick={() => toggleAudioTrack(i)}
                                className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                            >
                                <span className="flex flex-col items-start text-left">
                                    <span>{describeAudioTrack(track, i).name}</span>
                                    {describeAudioTrack(track, i).details && (
                                        <span className="text-xs text-white/50">{describeAudioTrack(track, i).details}</span>
                                    )}
                                </span>
                                {track.enabled && <Check className="w-4 h-4 shrink-0 text-primary" />}
                            </button>
                        ))}
                    </div>
                )
            case 'subtitles':
                return (
                    <div className="flex flex-col gap-1 min-w-[240px]">
                        <button
                            onClick={() => setSettingsTab('main')}
                            className="flex items-center gap-2 px-3 py-2 mb-2 rounded hover:bg-white/10 text-sm text-white/70 hover:text-white transition-colors border-b border-white/10"
                        >
                            <ChevronLeft className="w-4 h-4" />
                            <span>Back</span>
                        </button>
                        <button
                            onClick={disableSubtitles}
                            className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                        >
                            <span>Off</span>
                            {textTracks.every(t => t.mode === 'hidden') && <Check className="w-4 h-4 text-primary" />}
                        </button>
                        {textTracks.map((track, i) => (
                            <button
                                key={i}
                                onClick={() => toggleSubtitleTrack(i)}
                                className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                            >
                                <span className="flex flex-col items-start text-left">
                                    <span>{track.label || `Track ${i + 1}`}{track.language && track.language !== 'und' ? ` (${track.language})` : ''}</span>
                                    {(track.external || track.format !== 'vtt') && (
                                        <span className="text-xs text-white/50">
                                            {[track.external && 'Subtitle file', track.format === 'ass' && 'Styled', track.format === 'pgs' && 'Image'].filter(Boolean).join(' · ')}
                                        </span>
                                    )}
                                </span>
                                {track.mode === 'showing' && (loadingSubtitleIndex === i
                                    ? <Loader2 className="w-4 h-4 animate-spin text-white/60" />
                                    : <Check className="w-4 h-4 text-primary" />)}
                            </button>
                        ))}
                    </div>
                )
            case 'speed':
                return (
                    <div className="flex flex-col gap-1 min-w-[240px]">
                        <button
                            onClick={() => setSettingsTab('main')}
                            className="flex items-center gap-2 px-3 py-2 mb-2 rounded hover:bg-white/10 text-sm text-white/70 hover:text-white transition-colors border-b border-white/10"
                        >
                            <ChevronLeft className="w-4 h-4" />
                            <span>Back</span>
                        </button>
                        {[0.5, 0.75, 1, 1.25, 1.5, 2].map((rate) => (
                            <button
                                key={rate}
                                onClick={() => changePlaybackRate(rate)}
                                className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                            >
                                <span>{rate}x</span>
                                {playbackRate === rate && <Check className="w-4 h-4 text-primary" />}
                            </button>
                        ))}
                    </div>
                )
            case 'subtitleDelay':
                return (
                    <div className="flex flex-col gap-1 min-w-[240px]">
                        <button
                            onClick={() => setSettingsTab('main')}
                            className="flex items-center gap-2 px-3 py-2 mb-2 rounded hover:bg-white/10 text-sm text-white/70 hover:text-white transition-colors border-b border-white/10"
                        >
                            <ChevronLeft className="w-4 h-4" />
                            <span>Subtitle delay</span>
                        </button>
                        <div className="flex items-center justify-between gap-2 px-3 py-2">
                            <button
                                onClick={() => changeSubtitleDelay(subtitleDelay - SUBTITLE_DELAY_STEP)}
                                className="p-2 rounded hover:bg-white/10 text-white transition-colors"
                                aria-label="Show subtitles earlier"
                            >
                                <Minus className="w-4 h-4" />
                            </button>
                            <span className="text-sm text-white tabular-nums">{formatSubtitleDelay(subtitleDelay)}</span>
                            <button
                                onClick={() => changeSubtitleDelay(subtitleDelay + SUBTITLE_DELAY_STEP)}
                                className="p-2 rounded hover:bg-white/10 text-white transition-colors"
                                aria-label="Show subtitles later"
                            >
                                <Plus className="w-4 h-4" />
                            </button>
                        </div>
                        <button
                            onClick={() => changeSubtitleDelay(0)}
                            disabled={subtitleDelay === 0}
                            className="px-3 py-2 rounded hover:bg-white/10 text-sm text-white/70 hover:text-white disabled:opacity-40 disabled:hover:bg-transparent transition-colors text-left"
                        >
                            Reset
                        </button>
                    </div>
                )
            case 'subtitleSize':
                return (
                    <div className="flex flex-col gap-1 min-w-[240px]">
                        <button
                            onClick={() => setSettingsTab('main')}
                            className="flex items-center gap-2 px-3 py-2 mb-2 rounded hover:bg-white/10 text-sm text-white/70 hover:text-white transition-colors border-b border-white/10"
                        >
                            <ChevronLeft className="w-4 h-4" />
                            <span>Subtitle size</span>
                        </button>
                        {SUBTITLE_SIZES.map(size => (
                            <button
                                key={size.value}
                                onClick={() => {
                                    setSubtitleSize(size.value)
                                    setStoredValue(STORAGE_KEYS.subtitleSize, size.value)
                                    setSettingsTab('main')
                                }}
                                className="flex items-center justify-between px-3 py-2 rounded hover:bg-white/10 text-sm text-white transition-colors"
                            >
                                <span>{size.label}</span>
                                {subtitleSize === size.value && <Check className="w-4 h-4 text-primary" />}
                            </button>
                        ))}
                    </div>
                )
        }
    }

    return (
        <div
            ref={containerRef}
            data-video-player
            data-subtitle-size={subtitleSize}
            data-controls-visible={showControls}
            className="fixed inset-0 z-50 bg-black flex items-center justify-center group select-none"
            onMouseMove={showControlsHandler}
            onMouseLeave={() => isPlaying && !showSettings && setShowControls(false)}
        >
            {/* Video Element */}
            <div
                className="relative w-full h-full"
                onDoubleClick={handleDoubleClick}
                onClick={togglePlay}
            >
                <video
                    ref={videoRef}
                    className="w-full h-full object-contain"
                    autoPlay={autoPlayEnabled}
                    src={videoSrc}
                    onError={() => void handleVideoError()}
                    onTimeUpdate={handleTimeUpdate}
                    onLoadedMetadata={handleLoadedMetadata}
                    onPlay={() => {
                        setIsPlaying(true)
                        hideBufferingIndicator()
                    }}
                    onPause={() => {
                        setIsPlaying(false)
                        hideBufferingIndicator()
                    }}
                    onEnded={() => {
                        setIsPlaying(false)
                        hideBufferingIndicator()
                    }}
                    onWaiting={() => {
                        if (isScrubbingRef.current || Date.now() < suppressBufferingUntilRef.current) {
                            return
                        }

                        clearBufferingTimeout()
                        bufferingTimeoutRef.current = setTimeout(() => {
                            if (isScrubbingRef.current) return
                            if (Date.now() < suppressBufferingUntilRef.current) return
                            setIsBuffering(true)
                        }, 200)
                    }}
                    onPlaying={() => {
                        pendingPlayIntentRef.current = null
                        hideBufferingIndicator()
                    }}
                    onCanPlay={() => {
                        // A stream that was meant to stay paused has loaded; normal state from here.
                        if (pendingPlayIntentRef.current === false) pendingPlayIntentRef.current = null
                    }}
                    onSeeked={() => {
                        // A short grace period prevents spinner flash on successful seeks.
                        suppressBufferingUntilRef.current = Date.now() + 150
                        hideBufferingIndicator()
                    }}
                />
                <canvas
                    ref={pgsCanvasRef}
                    className="pgs-subtitles absolute inset-0 w-full h-full object-contain pointer-events-none"
                />
            </div>

            {/* Top Header */}
            <div className={`absolute top-0 left-0 right-0 p-6 bg-gradient-to-b from-black/80 to-transparent transition-opacity duration-300 z-20 ${showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-4">
                        <button
                            onClick={onClose}
                            className="text-white/80 hover:text-white hover:bg-white/10 p-2 rounded-full transition-colors pointer-events-auto"
                        >
                            <ChevronLeft className="w-8 h-8" />
                        </button>
                        <div>
                            <h2 className="text-xl font-bold text-white drop-shadow-md">{movie.show_title ?? movie.title}</h2>
                            <div className="flex items-center gap-2 text-sm">
                                {movie.show_title
                                    ? <span className="text-white/60">{episodeSubtitle(movie)}</span>
                                    : movie.year && <span className="text-white/60">{movie.year}</span>}
                                {playbackInfo?.mode === 'transcode' && (
                                    <span
                                        className="px-1.5 py-0.5 rounded bg-white/10 text-white/60 text-[11px] font-medium"
                                        title={`${playbackInfo.reason ?? 'Unsupported format'} — converting while playing. Seeking far ahead takes a moment.`}
                                    >
                                        Converted
                                    </span>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* Center Play/Pause Overlay removed per UX request */}

            {/* Click Feedback Animation */}
            {clickFeedback && (
                <div className="absolute inset-0 flex items-center justify-center z-20 pointer-events-none">
                    <div className="p-6 bg-black/40 rounded-full backdrop-blur-md animate-out fade-out zoom-out-75 fill-mode-forwards duration-500">
                        {clickFeedback === 'play' && <Play className="w-12 h-12 text-white fill-white" />}
                        {clickFeedback === 'pause' && <Pause className="w-12 h-12 text-white fill-white" />}
                        {clickFeedback === 'forward' && <SkipForward className="w-12 h-12 text-white fill-white" />}
                        {clickFeedback === 'rewind' && <SkipBack className="w-12 h-12 text-white fill-white" />}
                    </div>
                </div>
            )}

            {/* Volume OSD (keyboard volume changes) */}
            {showVolumeOsd && (
                <div className="absolute top-24 left-1/2 -translate-x-1/2 z-30 pointer-events-none animate-in fade-in duration-150">
                    <div className="flex items-center gap-3 px-4 py-2.5 rounded-full bg-black/70 backdrop-blur-md border border-white/10">
                        {isMuted || volume === 0 ? <VolumeX className="w-5 h-5 text-white" /> : <Volume2 className="w-5 h-5 text-white" />}
                        <div className="w-32 h-1 rounded-full bg-white/20 overflow-hidden">
                            <div className="h-full bg-white transition-[width] duration-150" style={{ width: `${(isMuted ? 0 : volume) * 100}%` }} />
                        </div>
                        <span className="w-9 text-right text-sm font-medium tabular-nums text-white">
                            {Math.round((isMuted ? 0 : volume) * 100)}
                        </span>
                    </div>
                </div>
            )}

            {/* Keyboard Shortcuts Overlay */}
            {showShortcuts && (
                <div
                    className="absolute inset-0 z-40 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
                    onClick={() => setShowShortcuts(false)}
                >
                    <div
                        className="w-full max-w-lg mx-6 bg-surface/95 border border-white/10 rounded-2xl p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-150"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between mb-5">
                            <h3 className="text-lg font-semibold text-white">Keyboard shortcuts</h3>
                            <button
                                onClick={() => setShowShortcuts(false)}
                                className="p-1.5 rounded-lg text-white/60 hover:text-white hover:bg-white/10 transition-colors"
                                aria-label="Close shortcuts"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2.5">
                            {SHORTCUTS.map(shortcut => (
                                <div key={shortcut.label} className="flex items-center justify-between gap-4 text-sm">
                                    <span className="text-white/70">{shortcut.label}</span>
                                    <span className="flex gap-1">
                                        {shortcut.keys.map(key => (
                                            <kbd key={key} className="min-w-[1.75rem] text-center font-sans text-xs text-white bg-white/10 border border-white/10 rounded-md px-1.5 py-0.5">
                                                {key}
                                            </kbd>
                                        ))}
                                    </span>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            )}

            {/* Probing the file / waiting for the first frame of a converted stream */}
            {!videoSrc && !isHlsAttached && !playbackError && (
                <div className="absolute inset-0 flex items-center justify-center z-20 pointer-events-none">
                    <div className="animate-spin rounded-full h-16 w-16 border-t-4 border-b-4 border-primary"></div>
                </div>
            )}

            {/* Playback Error */}
            {playbackError && (
                <div className="absolute inset-0 flex items-center justify-center z-30 pointer-events-none">
                    <div className="max-w-md mx-6 text-center pointer-events-auto">
                        <p className="text-xl font-semibold text-white">{playbackError}</p>
                        <p className="mt-2 text-sm text-white/60 break-all">{movie.file_path}</p>
                        <button
                            onClick={onClose}
                            className="mt-6 px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white font-medium border border-white/10 transition-colors"
                        >
                            Close
                        </button>
                    </div>
                </div>
            )}

            {/* Buffering Indicator */}
            {isBuffering && (
                <div className="absolute inset-0 flex items-center justify-center z-20 pointer-events-none">
                    <div className="animate-spin rounded-full h-16 w-16 border-t-4 border-b-4 border-primary"></div>
                </div>
            )}

            {/* Up Next Overlay */}
            {showUpNext && !showResumePrompt && (
                <div className="absolute bottom-28 right-8 z-30 animate-in slide-in-from-right fade-in duration-500">
                    <div className="max-w-sm transform transition-all animate-in zoom-in-95 slide-in-from-bottom-4 duration-500">
                        <div className="flex flex-col gap-3 w-full">
                            {hasNext && onNext && (
                                <button
                                    onClick={onNext}
                                    className="flex items-center justify-center gap-3 px-8 py-3.5 rounded-xl bg-white text-black hover:bg-white/90 transition-all font-bold text-sm tracking-wide hover:scale-105 active:scale-95 shadow-xl shadow-white/10"
                                >
                                    <SkipForward className="w-4 h-4 fill-current" />
                                    {movie.show_title ? 'NEXT EPISODE' : 'NEXT VIDEO'}
                                </button>
                            )}
                            {hasPrevious && onPrevious && (
                                <button
                                    onClick={onPrevious}
                                    className="flex items-center justify-center gap-2 px-6 py-3.5 rounded-xl bg-white/5 hover:bg-white/10 text-white/70 hover:text-white transition-all font-medium text-sm border border-white/5 hover:border-white/10 backdrop-blur-md"
                                >
                                    <SkipBack className="w-4 h-4" />
                                    Previous Video
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* Resume Prompt */}
            {showResumePrompt && (
                <div className="absolute inset-0 flex items-center justify-center z-30 animate-in fade-in duration-500">
                    {/* Dark gradient overlay to make text pop but keep video visible */}
                    <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/40 to-black/40 backdrop-blur-[1px]" />

                    <div className="relative max-w-md w-full mx-6 transform transition-all animate-in zoom-in-95 slide-in-from-bottom-4 duration-500">
                        <div className="flex flex-col items-start">
                            <div className="flex items-center gap-3 mb-6">
                                <div className="w-10 h-10 rounded-full bg-primary/20 flex items-center justify-center backdrop-blur-md border border-primary/10">
                                    <History className="w-5 h-5 text-primary" />
                                </div>
                                <span className="text-primary font-medium tracking-wide uppercase text-xs">Resume Playback</span>
                            </div>

                            <h3 className="text-4xl font-bold text-white mb-2 tracking-tight drop-shadow-lg">
                                Continue Watching?
                            </h3>

                            <p className="text-white/70 mb-8 text-lg font-light">
                                You left off at <span className="text-white font-medium">{formatTime(savedProgress || 0)}</span>
                            </p>

                            <div className="flex items-center gap-4 w-full sm:w-auto">
                                <button
                                    onClick={handleResume}
                                    className="flex-1 sm:flex-none flex items-center justify-center gap-3 px-8 py-3.5 rounded-xl bg-white text-black hover:bg-white/90 transition-all font-bold text-sm tracking-wide hover:scale-105 active:scale-95 shadow-xl shadow-white/10"
                                >
                                    <Play className="w-4 h-4 fill-current" />
                                    RESUME
                                </button>

                                <button
                                    onClick={handleRestart}
                                    className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-6 py-3.5 rounded-xl bg-white/5 hover:bg-white/10 text-white/70 hover:text-white transition-all font-medium text-sm border border-white/5 hover:border-white/10 backdrop-blur-md"
                                >
                                    <RotateCcw className="w-4 h-4" />
                                    Start Over
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Bottom Controls */}
            <div className={`absolute bottom-0 left-0 right-0 p-6 bg-gradient-to-t from-black/90 via-black/60 to-transparent transition-opacity duration-300 z-20 ${showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
                {/* Progress Bar */}
                <div
                    className="mb-4 group/progress relative h-2 flex items-center cursor-pointer pointer-events-auto"
                    onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect()
                        const x = e.clientX - rect.left
                        const percentage = x / rect.width
                        setHoverTime(percentage * duration)
                        setHoverPosition(x)
                    }}
                    onMouseLeave={() => {
                        setHoverTime(null)
                        setHoverPosition(null)
                    }}
                >
                    {/* Time Tooltip */}
                    {hoverTime !== null && hoverPosition !== null && (
                        <div
                            className="absolute bottom-4 -translate-x-1/2 bg-black/80 text-white text-xs px-2 py-1 rounded border border-white/10 pointer-events-none whitespace-nowrap z-30"
                            style={{ left: hoverPosition }}
                        >
                            {formatTime(hoverTime)}
                        </div>
                    )}

                    <input
                        type="range"
                        min="0"
                        max={duration}
                        value={isScrubbing ? (pendingSeekTimeRef.current ?? currentTime) : currentTime}
                        onChange={handleSeek}
                        onPointerDown={beginScrubSeek}
                        onPointerUp={commitScrubSeek}
                        onPointerCancel={commitScrubSeek}
                        onMouseDown={beginScrubSeek}
                        onMouseUp={commitScrubSeek}
                        onTouchStart={beginScrubSeek}
                        onTouchEnd={commitScrubSeek}
                        onBlur={commitScrubSeek}
                        className="absolute inset-0 w-full h-full opacity-0 z-20 cursor-pointer"
                    />
                    <div className="w-full h-1 bg-white/20 rounded-full overflow-hidden group-hover/progress:h-2 transition-all">
                        <div
                            className="h-full bg-primary relative"
                            style={{ width: `${(currentTime / duration) * 100}%` }}
                        >
                            <div className="absolute right-0 top-1/2 -translate-y-1/2 w-3 h-3 bg-white rounded-full shadow-lg scale-0 group-hover/progress:scale-100 transition-transform" />
                        </div>
                    </div>
                </div>

                <div className="flex items-center justify-between pointer-events-auto">
                    <div className="flex items-center gap-4">
                        <button onClick={togglePlay} className="text-white hover:text-primary transition-colors">
                            {isPlaying ? <Pause className="w-8 h-8 fill-current" /> : <Play className="w-8 h-8 fill-current" />}
                        </button>

                        <div className="flex items-center gap-2 text-white/80 hover:text-white transition-colors group/volume">
                            <button onClick={toggleMute}>
                                {isMuted || volume === 0 ? <VolumeX className="w-6 h-6" /> : <Volume2 className="w-6 h-6" />}
                            </button>
                            <input
                                type="range"
                                min="0"
                                max="1"
                                step="0.1"
                                value={isMuted ? 0 : volume}
                                onChange={handleVolumeChange}
                                className="w-0 overflow-hidden group-hover/volume:w-24 transition-all duration-300 h-1 bg-white/20 rounded-lg appearance-none cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:bg-white [&::-webkit-slider-thumb]:rounded-full"
                            />
                        </div>

                        <button
                            onClick={() => setShowRemainingTime(!showRemainingTime)}
                            className="text-sm text-white/80 hover:text-white font-medium tabular-nums min-w-[100px] text-left transition-colors"
                        >
                            {showRemainingTime
                                ? formatTime(currentTime - duration)
                                : `${formatTime(currentTime)} / ${formatTime(duration)}`
                            }
                        </button>
                    </div>

                    <div className="flex items-center gap-4 relative">
                        {/* Next/Previous Buttons */}
                        {hasPrevious && onPrevious && (
                            <button
                                onClick={onPrevious}
                                className="text-white/70 hover:text-white transition-colors"
                                title="Previous video (P)"
                            >
                                <SkipBack className="w-6 h-6" />
                            </button>
                        )}

                        {hasNext && onNext && (
                            <button
                                onClick={onNext}
                                className="text-white/70 hover:text-white transition-colors"
                                title="Next video (N)"
                            >
                                <SkipForward className="w-6 h-6" />
                            </button>
                        )}

                        {/* Settings Menu */}
                        {showSettings && (
                            <div className="absolute bottom-14 right-0 max-h-[calc(100vh-12rem)] overflow-y-auto overscroll-contain bg-black/90 backdrop-blur-md border border-white/10 rounded-xl p-2 min-w-[240px] shadow-2xl z-50 animate-in fade-in slide-in-from-bottom-2 duration-200">
                                {renderSettingsContent()}
                            </div>
                        )}

                        <button
                            onClick={() => {
                                setShowSettings(!showSettings)
                                setSettingsTab('main')
                            }}
                            className={`text-white/70 hover:text-white transition-colors ${showSettings ? 'text-white rotate-90' : ''} transform duration-300`}
                        >
                            <Settings className="w-6 h-6" />
                        </button>

                        {isPictureInPictureSupported && (
                            <button
                                onClick={togglePictureInPicture}
                                className={`transition-colors ${isPictureInPicture ? 'text-primary' : 'text-white/70 hover:text-white'}`}
                                title="Picture in Picture (I)"
                            >
                                <PictureInPicture2 className="w-6 h-6" />
                            </button>
                        )}

                        <button onClick={toggleFullscreen} className="text-white/70 hover:text-white transition-colors">
                            {isFullscreen ? <Minimize className="w-6 h-6" /> : <Maximize className="w-6 h-6" />}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    )
}
