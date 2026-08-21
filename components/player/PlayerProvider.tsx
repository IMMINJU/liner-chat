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
 * - EmbedController의 실제 메서드: loadUri, loadEntity, play, pause, resume,
 *   togglePlay, restart, seek, addListener, removeListener, destroy.
 * - 곡을 갈아끼우면 'ready'가 다시 발화한다. 그 콜백에서 play()를 부르면
 *   이어서 재생된다(클릭에서 소리까지 약 0.6초).
 * - 첫 재생이 사용자 클릭에서 시작되므로 자동재생 정책에 막히지 않는다.
 *   임베드가 독에 늘 보이므로 막혀도 사용자가 직접 누를 수 있다.
 *
 * 2026-08-21: loadEntity를 쓰지 않고 곡마다 iframe을 새로 만든다.
 * loadEntity는 **살아 있는 iframe을 내비게이션**하는데, iframe 내비게이션은
 * 최상위 세션 히스토리에 항목을 하나씩 밀어 넣는다. 상세 페이지에서 곡을 세 번
 * 누르면 history.length가 3 → 4 → 5로 늘어 뒤로 가기를 그만큼 눌러야 홈으로
 * 돌아갔다(브라우저 실측). 새 iframe을 삽입할 때의 최초 로드는 push가 아니라
 * replace라 히스토리가 늘지 않으므로, 컨트롤러를 버리고 다시 만든다.
 * 비용은 매번 iframe 재생성이고, 체감 지연은 loadEntity와 비슷하다.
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
  /** 연달아 누른 재생 요청 중 마지막 것만 살리기 위한 순번 */
  const playSeqRef = useRef(0)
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
    setStatus('loading')
    const uri = `spotify:track:${track.id}`
    const seq = ++playSeqRef.current

    // 이전 컨트롤러는 버린다. loadEntity로 같은 iframe을 내비게이션하면 브라우저
    // 히스토리가 곡마다 하나씩 쌓인다(위 주석 참조).
    controllerRef.current?.destroy()
    controllerRef.current = null

    loadIframeApi()
      .then((api) => {
        // 연달아 눌렀으면 마지막 것만 살린다.
        if (seq !== playSeqRef.current) return
        const host = hostRef.current
        if (!host) throw new Error('no host')
        // createController는 넘긴 요소를 iframe으로 교체한다 — 자식을 하나 만들어 넘긴다.
        // 새로 삽입한 iframe의 최초 로드는 replace라 히스토리를 늘리지 않는다.
        const el = document.createElement('div')
        host.replaceChildren(el)
        api.createController(el, { uri, width: '100%', height: 80, theme: 'dark' }, (controller) => {
          if (seq !== playSeqRef.current) {
            controller.destroy()
            return
          }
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
 * 지면 위에 떠 있는 잉크색 패널 하나다. 임베드(?theme=0) 카드는 실측 #1F1F1F이고
 * 우리가 못 바꾸므로, 독을 그보다 조금 밝은 잉크색으로 두고 임베드를 그 안에
 * 20px 반경으로 감싼다. 액자처럼 보이지 않게 패딩은 좌우 20px만 준다.
 *
 * 재생 전에는 독이 보이지 않는다. host는 컨트롤러가 생긴 뒤에만 iframe이 되므로
 * 비어 있을 때 감춰도 안전하다. 다만 DOM에서 빼면 안 된다 — 컨트롤러가 이 요소를
 * 물고 있고, 곡 교체는 같은 iframe에서 일어난다.
 */
function Dock({ hostRef }: { hostRef: React.RefObject<HTMLDivElement | null> }) {
  const { current } = usePlayer()

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[100] px-4 pb-4 sm:px-6 sm:pb-6"
      style={{
        opacity: current ? 1 : 0,
        transition: 'opacity 320ms cubic-bezier(0.2, 0.8, 0.2, 1)',
        height: current ? undefined : 0,
        overflow: current ? undefined : 'hidden',
      }}
    >
      <div
        className="pointer-events-auto mx-auto flex max-w-[1440px] flex-col items-stretch gap-3 rounded-[2rem] bg-ink p-4 sm:flex-row sm:items-center sm:gap-7 sm:rounded-[2.25rem] sm:px-7 sm:py-4"
        style={{ pointerEvents: current ? undefined : 'none' }}
      >
        {/* 왼쪽: 어디까지 왔는지. 좁은 화면에서는 임베드 한 줄만 남긴다. */}
        <div className={`hidden shrink-0 flex-col gap-1 sm:flex sm:w-60 ${current ? '' : 'invisible'}`}>
          <span className="font-display text-[13px] font-semibold uppercase tracking-[0.12em] text-lemon">
            {m.curation.nowDigging}
          </span>
          <span className="font-korean truncate text-sm font-medium text-[color:rgba(251,250,243,0.85)]">
            {current?.index && current.total
              ? `${m.curation.playingPosition(current.index, current.total)}${current.section ? ` · ${current.section}` : ''}`
              : (current?.section ?? '')}
          </span>
        </div>

        {/* 가운데: 임베드. host는 항상 DOM에 둔다 — 컨트롤러가 이 요소를 iframe으로
            바꾸고, 이후 곡 교체는 같은 iframe에서 일어나므로 언마운트하면 안 된다.
            Open in Spotify는 임베드 안에 이미 있어서 우리가 또 걸지 않는다. */}
        <div
          className="min-w-0 flex-1 overflow-hidden rounded-[20px]"
          style={{ display: current ? 'block' : 'none', background: EMBED_CARD }}
        >
          <div ref={hostRef} style={{ minHeight: 80 }} />
        </div>
      </div>
    </div>
  )
}
