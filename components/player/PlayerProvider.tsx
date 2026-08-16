'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { messages as m } from '@/lib/messages'

/*
 * 페이지 전체에서 Spotify 임베드는 **하나**다. 하단 독에 고정돼 있고, 트랙 항목의
 * 재생 버튼(mono 인덱스 번호)은 우리가 그린 것이며 누르면 이 컨트롤러의 곡을
 * 갈아끼운다. 예전에는 트랙마다 iframe을 렌더해서 한 페이지에 10개가 깔렸다.
 *
 * 2026-08-16 브라우저 실측으로 확인한 것:
 * - EmbedController에 loadEntity(uri)가 있고, 컨트롤러와 iframe을 유지한 채
 *   곡만 바꾼다. 실제 메서드: loadUri, loadEntity, play, pause, resume,
 *   togglePlay, restart, seek, addListener, removeListener, destroy.
 * - 곡을 갈아끼우면 'ready'가 다시 발화한다. 그 콜백에서 play()를 부르면
 *   이어서 재생된다(클릭에서 소리까지 약 0.6초).
 * - 첫 재생이 사용자 클릭에서 시작되므로 자동재생 정책에 막히지 않는다.
 *   임베드가 독에 늘 보이므로 막혀도 사용자가 직접 누를 수 있다.
 *
 * 임베드를 숨기지 않는 이유(약관·미리듣기 안내·폴백)는 docs/design-system.md.
 */

const IFRAME_API_SRC = 'https://open.spotify.com/embed/iframe-api/v1'
/** 스크립트 로드 상한. 오프라인·차단 환경에서 매달리지 않게. */
const API_TIMEOUT_MS = 12_000
/**
 * 임베드(?theme=0) 카드의 실측 배경색. 우리가 못 바꾸는 값이라 팔레트 변수로
 * 두지 않는다. 독이 이 색을 그대로 써서 임베드가 이음매 없이 앉는다.
 */
const EMBED_CARD = '#1F1F1F'

export type PlayerTrack = {
  id: string
  name: string
  artist: string
  spotifyUrl: string | null
  /** 독에 표기할 소속 섹션 (카테고리 표시 이름) */
  section?: string
  /** 1-based 위치와 전체 개수 */
  index?: number
  total?: number
}

type EmbedController = {
  play: () => void
  pause: () => void
  togglePlay: () => void
  destroy: () => void
  loadEntity: (uri: string) => void
  addListener: (
    event: 'ready' | 'playback_update',
    cb: (e: { data?: { isPaused?: boolean; position?: number; duration?: number } }) => void
  ) => void
}
type IFrameAPI = {
  createController: (
    el: HTMLElement,
    options: { uri: string; width?: string | number; height?: string | number; theme?: string },
    cb: (c: EmbedController) => void
  ) => void
}
declare global {
  interface Window {
    onSpotifyIframeApiReady?: (api: IFrameAPI) => void
    __spotifyIframeApi?: IFrameAPI
  }
}

let apiPromise: Promise<IFrameAPI> | null = null
function loadIframeApi(): Promise<IFrameAPI> {
  if (typeof window === 'undefined') return Promise.reject(new Error('no window'))
  if (window.__spotifyIframeApi) return Promise.resolve(window.__spotifyIframeApi)
  if (apiPromise) return apiPromise
  apiPromise = new Promise<IFrameAPI>((resolve, reject) => {
    const prev = window.onSpotifyIframeApiReady
    window.onSpotifyIframeApiReady = (api) => {
      window.__spotifyIframeApi = api
      prev?.(api)
      resolve(api)
    }
    const s = document.createElement('script')
    s.src = IFRAME_API_SRC
    s.async = true
    s.onerror = () => {
      apiPromise = null
      reject(new Error('iframe api load failed'))
    }
    document.head.appendChild(s)
    setTimeout(() => reject(new Error('iframe api timeout')), API_TIMEOUT_MS)
  })
  return apiPromise
}

type PlayerState = {
  current: PlayerTrack | null
  isPlaying: boolean
  status: 'idle' | 'loading' | 'playing' | 'paused' | 'failed'
  /** 0..1 재생 위치 — 시드 커버 아래 진행선에 쓴다 */
  progress: number
  play: (track: PlayerTrack) => void
  toggle: () => void
}

const Ctx = createContext<PlayerState | null>(null)

export function usePlayer(): PlayerState {
  const ctx = useContext(Ctx)
  if (!ctx) {
    // 프로바이더 밖에서도 렌더는 되게 둔다(사용자에게 보이는 실패 없음).
    return { current: null, isPlaying: false, status: 'idle', progress: 0, play: () => {}, toggle: () => {} }
  }
  return ctx
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const controllerRef = useRef<EmbedController | null>(null)
  const [current, setCurrent] = useState<PlayerTrack | null>(null)
  const [status, setStatus] = useState<PlayerState['status']>('idle')
  const [progress, setProgress] = useState(0)

  useEffect(() => {
    // 첫 클릭 지연을 줄이려고 스크립트만 미리 받아 둔다. 실패는 조용히.
    loadIframeApi().catch(() => {})
    return () => {
      controllerRef.current?.destroy()
      controllerRef.current = null
    }
  }, [])

  const play = useCallback((track: PlayerTrack) => {
    setCurrent(track)
    setProgress(0)
    const uri = `spotify:track:${track.id}`

    if (controllerRef.current) {
      // 컨트롤러/iframe은 그대로 두고 곡만 교체한다. 교체하면 'ready'가 다시
      // 발화하고, 아래에서 등록해 둔 핸들러가 play()를 부른다.
      setStatus('loading')
      controllerRef.current.loadEntity(uri)
      return
    }

    setStatus('loading')
    loadIframeApi()
      .then((api) => {
        const host = hostRef.current
        if (!host) throw new Error('no host')
        // createController는 넘긴 요소를 iframe으로 교체한다 — 자식을 하나 만들어 넘긴다.
        const el = document.createElement('div')
        host.replaceChildren(el)
        api.createController(el, { uri, width: '100%', height: 80, theme: 'dark' }, (controller) => {
          controllerRef.current = controller
          controller.addListener('ready', () => controller.play())
          controller.addListener('playback_update', (e) => {
            const d = e.data
            if (!d || d.isPaused === undefined) return
            setStatus(d.isPaused ? 'paused' : 'playing')
            if (d.duration && d.position !== undefined) {
              setProgress(Math.min(1, Math.max(0, d.position / d.duration)))
            }
          })
        })
      })
      .catch((err) => {
        console.log(`[player] ${err instanceof Error ? err.message : String(err)}`)
        setStatus('failed')
      })
  }, [])

  const toggle = useCallback(() => {
    controllerRef.current?.togglePlay()
  }, [])

  const value = useMemo<PlayerState>(
    () => ({ current, isPlaying: status === 'playing', status, progress, play, toggle }),
    [current, status, progress, play, toggle]
  )

  return (
    <Ctx.Provider value={value}>
      {children}
      <Dock hostRef={hostRef} />
    </Ctx.Provider>
  )
}

/**
 * 하단 독.
 *
 * 톤은 임베드에 맞춘다. 임베드(?theme=0) 카드는 실측 #1F1F1F이고 우리가 못 바꾼다.
 * 바도 같은 색을 낮은 불투명도로 깔고 뒤를 흐려서, 임베드가 액자 없이 그대로
 * 얹혀도 경계가 생기지 않게 한다. 위쪽 경계는 1px 괘선이 아니라 72px 번짐이다.
 *
 * 재생 전에는 독이 보이지 않는다. host는 컨트롤러가 생긴 뒤에만 iframe이 되므로
 * 비어 있을 때 감춰도 안전하다. 다만 DOM에서 빼면 안 된다 — 컨트롤러가 이 요소를
 * 물고 있고, 곡 교체는 같은 iframe에서 일어난다.
 */
function Dock({ hostRef }: { hostRef: React.RefObject<HTMLDivElement | null> }) {
  const { current } = usePlayer()

  return (
    <div
      className="fixed inset-x-0 bottom-0 z-[100]"
      style={{
        // 투명도만 쓰고 블러는 걸지 않는다 — 뒤 지면이 그대로 비쳐야 독이
        // 얹혀 있다는 느낌이 산다.
        background: `rgba(31,31,31,${current ? 0.72 : 0})`,
        opacity: current ? 1 : 0,
        pointerEvents: current ? undefined : 'none',
        height: current ? undefined : 0,
        overflow: current ? undefined : 'hidden',
      }}
    >
      {/* 위 경계는 선이 아니라 번짐이다. 바 위로 72px 그라디언트를 얕게 깔아
          지면이 독으로 스며들게 한다(1px 괘선을 두면 잘린 것처럼 보인다). */}
      {current ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0"
          style={{
            top: -72,
            height: 72,
            background: 'linear-gradient(to top, rgba(31,31,31,0.72), rgba(31,31,31,0))',
          }}
        />
      ) : null}
      {/* 좁은 화면에서는 임베드 한 줄만 남긴다 — 3분할을 유지하면 좌우 칸이
          눌려서 글자가 두 줄로 접힌다. */}
      <div className="mx-auto grid max-w-[1200px] grid-cols-1 items-center gap-4 px-4 py-3 md:grid-cols-[1fr_minmax(0,640px)_1fr] md:px-8">
        {/* 왼쪽: 어디까지 왔는지 */}
        <div className={`hidden md:block ${current ? '' : 'invisible'}`}>
          <div className="font-mono text-[8px] uppercase tracking-[0.18em] text-[color:var(--muted-foreground)]">
            {m.curation.nowDigging}
          </div>
          <div className="font-mono text-[12px] tabular-nums">
            {current?.index && current.total
              ? m.curation.playingPosition(current.index, current.total)
              : '—'}
          </div>
          <div
            className="font-korean-sans text-[10px] uppercase tracking-[0.1em]"
            style={{ color: 'var(--teal)' }}
          >
            {current?.section ?? ''}
          </div>
        </div>

        {/* 가운데: 임베드. 액자(테두리·패딩)를 두지 않는다 — 바 배경이 카드와
            같은 색이라 그대로 놓으면 경계가 사라진다.
            host는 항상 DOM에 둔다 — 컨트롤러가 이 요소를 iframe으로 바꾸고,
            이후 곡 교체는 같은 iframe에서 일어나므로 언마운트하면 안 된다. */}
        <div style={{ display: current ? 'block' : 'none' }}>
          <div ref={hostRef} style={{ minHeight: 80 }} />
        </div>

        {/* 오른쪽은 비워 둔다 — 임베드를 가운데에 잡아 두는 역할만 한다.
            Open in Spotify는 임베드 안에 이미 있어서 우리가 또 걸지 않는다. */}
        <div aria-hidden className="hidden md:block" />
      </div>
    </div>
  )
}
