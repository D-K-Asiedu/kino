/**
 * Plays kino-stream://play streams (electron/lib/streaming.ts) through Media Source Extensions.
 *
 * Such a stream can start anywhere in the movie but can't be seeked itself, and copied video only
 * starts on a keyframe, seconds before the position that was asked for. Its timestamps are movie
 * times though, so with the buffer in our hands the element can be seeked like any other video: the
 * position is exact, and a seek outside the buffer just requests a new stream from there.
 */

// Requested this long before the wanted position, so the converted audio covers it from the start.
const LEAD_IN_SECONDS = 0.5
// Conversion runs far faster than playback, so it is paused once this much is buffered ahead.
const BUFFER_AHEAD_SECONDS = 45
const BUFFER_BEHIND_SECONDS = 30
// A seek this far past the end of the buffer waits for the running stream instead of a new one.
const WAIT_AHEAD_SECONDS = 5
// Held-down arrow keys seek ~30 times a second; only the position they settle on is requested.
const SEEK_SETTLE_MS = 60

interface ConvertedStreamOptions {
    /** Stream URL for playing from `start` (movie seconds). */
    urlFor: (start: number) => string
    startAt: number
    /** Seconds; 0 when unknown. */
    duration: number
    /** The stream can't be played (conversion failed or the codec isn't supported). */
    onError: (error: unknown) => void
}

const hex = (value: number) => value.toString(16).padStart(2, '0').toUpperCase()

/** Offset of a box's payload, found by its four-character type; -1 when absent. */
function findBox(data: Uint8Array, type: string) {
    const [a, b, c, d] = [...type].map(ch => ch.charCodeAt(0))
    for (let i = 4; i + 4 <= data.length; i++) {
        if (data[i] === a && data[i + 1] === b && data[i + 2] === c && data[i + 3] === d) return i + 4
    }
    return -1
}

/** Length of the ftyp and moov boxes the stream begins with; null until all of them has arrived. */
function initSegmentLength(data: Uint8Array) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    let offset = 0
    while (offset + 8 <= data.length) {
        const size = view.getUint32(offset)
        const type = String.fromCharCode(...data.subarray(offset + 4, offset + 8))
        if (size < 8) throw new Error(`Unexpected box in stream: ${type}`)
        offset += size
        if (type === 'moov') return offset <= data.length ? offset : null
    }
    return null
}

/** MIME type with codec strings, read from the decoder configuration in the init segment. */
function mimeTypeOf(init: Uint8Array) {
    const codecs: string[] = []
    const avc = findBox(init, 'avcC')
    const hevc = findBox(init, 'hvcC')
    const av1 = findBox(init, 'av1C')
    const vp9 = findBox(init, 'vpcC')
    if (avc >= 0) {
        codecs.push(`avc1.${hex(init[avc + 1])}${hex(init[avc + 2])}${hex(init[avc + 3])}`)
    } else if (hevc >= 0) {
        const profile = init[hevc + 1]
        // The compatibility flags are written in reverse bit order.
        let compatibility = 0
        for (let bit = 0; bit < 32; bit++) {
            if (init[hevc + 2 + (bit >> 3)] & (0x80 >> (bit & 7))) compatibility += 2 ** bit
        }
        const constraints = [...init.subarray(hevc + 6, hevc + 12)]
        while (constraints.length > 1 && constraints[constraints.length - 1] === 0) constraints.pop()
        codecs.push([
            'hvc1',
            `${['', 'A', 'B', 'C'][profile >> 6]}${profile & 0x1f}`,
            compatibility.toString(16).toUpperCase(),
            `${profile & 0x20 ? 'H' : 'L'}${init[hevc + 12]}`,
            ...constraints.map(hex),
        ].join('.'))
    } else if (av1 >= 0) {
        const flags = init[av1 + 2]
        const profile = init[av1 + 1] >> 5
        const level = init[av1 + 1] & 0x1f
        const depth = flags & 0x40 ? (profile === 2 && flags & 0x20 ? 12 : 10) : 8
        codecs.push(`av01.${profile}.${String(level).padStart(2, '0')}${flags & 0x80 ? 'H' : 'M'}.${String(depth).padStart(2, '0')}`)
    } else if (vp9 >= 0) {
        // After the version and flags: profile, level, then bit depth in the top four bits.
        const two = (value: number) => String(value).padStart(2, '0')
        codecs.push(`vp09.${two(init[vp9 + 4])}.${two(init[vp9 + 5])}.${two(init[vp9 + 6] >> 4)}`)
    }
    if (findBox(init, 'mp4a') >= 0) codecs.push('mp4a.40.2')
    return `video/mp4; codecs="${codecs.join(', ')}"`
}

/** Resolves after `ms`, or as soon as `signal` aborts, so a seek never waits for it. */
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const finish = () => {
        window.clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        resolve()
    }
    const timer = window.setTimeout(finish, ms)
    signal.addEventListener('abort', finish)
})

const once = (target: EventTarget, type: string) =>
    new Promise<void>(resolve => target.addEventListener(type, () => resolve(), { once: true }))

export class ConvertedStream {
    private readonly mediaSource = new MediaSource()
    private readonly objectUrl = URL.createObjectURL(this.mediaSource)
    private sourceBuffer: SourceBuffer | null = null
    private destroyed = false
    /** The request being read; aborting it stops the conversion. */
    private request: AbortController | null = null
    private requestStart = 0
    /** Whether the buffer holds the current request's data; until then it is the previous one's, about to go. */
    private bufferIsCurrent = false
    private seekTimer: number | undefined
    /** Loads run one after another, since they share the source buffer. */
    private loading: Promise<void> = Promise.resolve()

    constructor(private readonly video: HTMLVideoElement, private readonly options: ConvertedStreamOptions) {
        video.src = this.objectUrl
        // Before metadata has loaded this sets the position playback starts from.
        video.currentTime = options.startAt
        this.mediaSource.addEventListener('sourceopen', () => {
            URL.revokeObjectURL(this.objectUrl)
            if (this.destroyed) return
            this.mediaSource.duration = options.duration > 0 ? options.duration : Infinity
            this.load(options.startAt)
        }, { once: true })
        video.addEventListener('seeking', this.handleSeeking)
    }

    destroy() {
        this.destroyed = true
        window.clearTimeout(this.seekTimer)
        this.request?.abort()
        this.video.removeEventListener('seeking', this.handleSeeking)
        this.video.removeAttribute('src')
        this.video.load()
    }

    private handleSeeking = () => {
        window.clearTimeout(this.seekTimer)
        if (this.isCovered(this.video.currentTime)) return
        this.seekTimer = window.setTimeout(() => {
            const time = this.video.currentTime
            if (!this.isCovered(time)) this.load(time)
        }, SEEK_SETTLE_MS)
    }

    /** Whether `time` is buffered, or the running stream is about to get there. */
    private isCovered(time: number) {
        const { buffered } = this.video
        if (this.request && (!this.bufferIsCurrent || buffered.length === 0)) {
            return time >= this.requestStart && time <= this.requestStart + LEAD_IN_SECONDS + WAIT_AHEAD_SECONDS
        }
        for (let i = 0; i < buffered.length; i++) {
            if (time >= buffered.start(i) && time < buffered.end(i)) return true
        }
        if (!this.request || buffered.length === 0) return false
        // Anything before the end that isn't buffered has been dropped again (waitForRoom).
        const end = buffered.end(buffered.length - 1)
        return time >= end && time <= end + WAIT_AHEAD_SECONDS
    }

    private load(time: number) {
        this.request?.abort()
        const request = new AbortController()
        this.request = request
        const start = Math.max(0, time - LEAD_IN_SECONDS)
        this.requestStart = start
        this.bufferIsCurrent = false
        this.loading = this.loading.then(async () => {
            if (request.signal.aborted) return
            try {
                await this.stream(start, request.signal)
            } catch (error) {
                if (!request.signal.aborted && !this.destroyed) this.options.onError(error)
            } finally {
                if (this.request === request) this.request = null
            }
        })
    }

    private async stream(start: number, signal: AbortSignal) {
        const response = await fetch(this.options.urlFor(start), { signal })
        if (signal.aborted) return
        if (response.status !== 200 || !response.body) throw new Error(`Stream failed (${response.status})`)
        const reader = response.body.getReader()

        // The codecs are only known once the init segment is complete.
        let head = new Uint8Array(0)
        while (initSegmentLength(head) === null) {
            const { done, value } = await reader.read()
            if (done) throw new Error('Stream ended before it started')
            const joined = new Uint8Array(head.length + value.length)
            joined.set(head)
            joined.set(value, head.length)
            head = joined
        }
        if (signal.aborted) return
        await this.prepareBuffer(mimeTypeOf(head.subarray(0, initSegmentLength(head)!)))

        if (signal.aborted) return
        this.bufferIsCurrent = true
        await this.append(head, signal)
        while (!signal.aborted) {
            await this.waitForRoom(signal)
            const { done, value } = await reader.read()
            if (signal.aborted) return
            if (done) {
                if (this.mediaSource.readyState === 'open') this.mediaSource.endOfStream()
                return
            }
            await this.append(value, signal)
        }
    }

    /** An empty source buffer for a stream of this type; the last picture stays on screen meanwhile. */
    private async prepareBuffer(mimeType: string) {
        if (!this.sourceBuffer) {
            if (!MediaSource.isTypeSupported(mimeType)) throw new Error(`Unsupported stream: ${mimeType}`)
            this.sourceBuffer = this.mediaSource.addSourceBuffer(mimeType)
            return
        }
        // Drops what is left of a fragment the previous stream was cut off in.
        if (this.mediaSource.readyState === 'open') this.sourceBuffer.abort()
        await this.remove(0, Infinity)
    }

    private async remove(start: number, end: number) {
        const buffer = this.sourceBuffer!
        if (end <= start || this.mediaSource.readyState === 'closed') return
        const updated = once(buffer, 'updateend')
        buffer.remove(start, end)
        await updated
    }

    private async append(data: Uint8Array, signal: AbortSignal) {
        const buffer = this.sourceBuffer!
        while (!signal.aborted && this.mediaSource.readyState !== 'closed') {
            try {
                const updated = once(buffer, 'updateend')
                buffer.appendBuffer(data as Uint8Array<ArrayBuffer>)
                await updated
                this.skipStartGap()
                return
            } catch (error) {
                // High-bitrate video can fill the buffer before the limits above; make room as it plays.
                if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error
                await this.remove(0, this.video.currentTime - 5)
                await sleep(500, signal)
            }
        }
    }

    /** The first frame can be a fraction of a second into the movie; playback would wait for the gap to fill. */
    private skipStartGap() {
        const { video } = this
        if (video.buffered.length === 0) return
        const gap = video.buffered.start(0) - video.currentTime
        if (gap > 0 && gap < 1) video.currentTime = video.buffered.start(0) + 0.01
    }

    /** Resolves once more should be buffered. Not reading holds the conversion up, as its output pipe fills. */
    private async waitForRoom(signal: AbortSignal) {
        const { video } = this
        while (!signal.aborted) {
            const { buffered } = video
            if (buffered.length === 0) return
            if (buffered.start(0) < video.currentTime - BUFFER_BEHIND_SECONDS * 2) {
                await this.remove(0, video.currentTime - BUFFER_BEHIND_SECONDS)
            }
            if (buffered.end(buffered.length - 1) - video.currentTime < BUFFER_AHEAD_SECONDS) return
            await sleep(250, signal)
        }
    }
}
