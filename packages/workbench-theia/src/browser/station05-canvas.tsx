import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  getStation05Status,
  loadStation05Scene,
  loadStation05Teaching,
  runStation05Workflow,
  watchStation05Robot,
  type Station05Pose,
  type Station05Scene,
} from '@unilab/services/station05'
import { MaterialTwinScene, type MaterialTwinSceneProps } from '@unilab/pascal-lab-plugin/twin'
import type { MaterialAggregate } from '@unilab/material/domain'

type Teaching = Awaited<ReturnType<typeof loadStation05Teaching>>
const emptyIds: readonly string[] = []
const availableStates = ['idle', 'succeeded', 'failed', 'cancelled', 'canceled']

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export default function Station05Canvas({
  workbenchGraph,
  selectedMaterialIds = emptyIds,
  onSelectionChange,
  ...layers
}: Pick<
  MaterialTwinSceneProps,
  | 'selectedMaterialIds'
  | 'onSelectionChange'
  | 'showSites'
  | 'showMaterialLabels'
  | 'showMaterialTransfers'
  | 'materialTransferRoutes'
> & {
  workbenchGraph: readonly MaterialAggregate[]
}) {
  const [attempt, setAttempt] = useState(0)
  const [scene, setScene] = useState<Station05Scene>()
  const [sceneError, setSceneError] = useState('')
  const [showCover, setShowCover] = useState(false)
  const [livePose, setLivePose] = useState<Station05Pose>()
  const [feedError, setFeedError] = useState('')
  const [preview, setPreview] = useState(false)
  const [teaching, setTeaching] = useState<Teaching>()
  const [teachingError, setTeachingError] = useState('')
  const [routeIndex, setRouteIndex] = useState(0)
  const [step, setStep] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [runMessage, setRunMessage] = useState('')
  const requestKey = useRef<string | null>(null)
  const submittingRef = useRef(false)
  const route = teaching?.routes[routeIndex]
  const point = route?.points[step]
  const pose = preview ? (point ? teaching?.poses[point] : undefined) : livePose

  useEffect(() => {
    const controller = new AbortController()
    setSceneError('')
    loadStation05Scene(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        setScene(result)
        setShowCover(result.enclosureVisible)
      })
      .catch((error) => {
        if (!controller.signal.aborted) setSceneError(message(error))
      })
    return () => controller.abort()
  }, [attempt])

  useEffect(() => {
    if (!scene) return
    return watchStation05Robot(
      scene.robotMaterialId,
      (pose) => {
        setFeedError('')
        setLivePose(pose)
      },
      (error) => setFeedError(error.message),
    )
  }, [scene])

  useEffect(() => {
    if (!preview || teaching) return
    const controller = new AbortController()
    setTeachingError('')
    loadStation05Teaching(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        if (!data.routes.length) throw new Error('工站未提供可播放的示教路线')
        setTeaching(data)
      })
      .catch((error) => {
        if (!controller.signal.aborted) setTeachingError(message(error))
      })
    return () => controller.abort()
  }, [preview, teaching])

  useEffect(() => {
    if (!playing || !route) return
    // Show each recorded waypoint once, in controller program order.
    const timer = window.setTimeout(() => {
      if (step + 1 < route.points.length) setStep(step + 1)
      else setPlaying(false)
    }, 800)
    return () => window.clearTimeout(timer)
  }, [playing, route, step])

  const joints = useMemo(() => {
    if (!scene || !pose) return undefined
    return {
      [scene.robotMaterialId]: Object.fromEntries(
        pose.jointsRad.map((radians, index) => [`cr5_joint_${index + 1}`, radians]),
      ),
    }
  }, [scene, pose])
  const hiddenIds = useMemo(
    () => (scene && !showCover ? [scene.enclosureMaterialId] : emptyIds),
    [scene, showCover],
  )
  // Keep Workbench identity, labels, sites and selection authoritative. The simulation
  // supplies model bindings and calibrated placement for the same material UUIDs.
  const assembly = useMemo(() => {
    if (!scene) return []
    const byId = new Map(scene.aggregates.map((node) => [node.material.id, node]))
    const workspaceIds = new Set(workbenchGraph.map((node) => node.material.id))
    const projected = workbenchGraph.map((node) => {
      const sim = byId.get(node.material.id)
      if (!sim) return node
      return {
        ...node,
        placement: sim.placement,
        material: {
          ...node.material,
          config: {
            ...node.material.config,
            rendering: sim.material.config.rendering,
            logical_mount: sim.material.config.logical_mount,
          },
        },
      }
    })
    // The magnetic stirrers share a single CAD assembly with its own display-only UUID.
    const displayOnlyIds = new Set(
      scene.modules.filter((module) => module.displayOnly).map((module) => module.materialId),
    )
    return projected.concat(
      scene.aggregates.filter(
        (node) => !workspaceIds.has(node.material.id) && displayOnlyIds.has(node.material.id),
      ),
    )
  }, [scene, workbenchGraph])
  const submit = useCallback(async () => {
    if (submittingRef.current) return
    submittingRef.current = true
    setSubmitting(true)
    setRunMessage('')
    try {
      const state = await getStation05Status()
      setPlaying(false)
      setPreview(false)
      if (availableStates.includes(state.status)) {
        requestKey.current ??= crypto.randomUUID()
        const id = await runStation05Workflow(state.workflowId, requestKey.current)
        requestKey.current = null
        setRunMessage(`已提交单盘仿真 · ${id.slice(0, 8)}`)
      } else {
        setRunMessage(`当前仿真任务 · ${state.status}`)
      }
    } catch (error) {
      setRunMessage(message(error))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [])

  if (!scene)
    return (
      <div className="station05-canvas-message" role={sceneError ? 'alert' : 'status'}>
        {sceneError ? (
          <>
            05 站仿真服务连接失败 · {sceneError}
            <button type="button" onClick={() => setAttempt((value) => value + 1)}>
              重新连接
            </button>
          </>
        ) : (
          '正在读取 05 站装配模型…'
        )}
      </div>
    )

  return (
    <section className="station05-canvas" aria-label="05 站数字孪生">
      <div className="station05-canvas-tools">
        <label>
          <input
            type="checkbox"
            checked={showCover}
            onChange={(e) => setShowCover(e.target.checked)}
          />{' '}
          显示外罩
        </label>
        <span className="station05-canvas-divider" aria-hidden="true" />
        <label>
          机械臂{' '}
          <select
            aria-label="机械臂模式"
            value={preview ? 'preview' : 'live'}
            onChange={(e) => {
              setPlaying(false)
              setPreview(e.target.value === 'preview')
            }}
          >
            <option value="live">跟随仿真</option>
            <option value="preview">示教预览</option>
          </select>
        </label>
        {preview && teaching && route && (
          <>
            <select
              aria-label="示教路线"
              value={routeIndex}
              onChange={(e) => {
                setRouteIndex(Number(e.target.value))
                setStep(0)
                setPlaying(false)
              }}
            >
              {teaching.routes.map((r, i) => (
                <option key={i} value={i}>
                  {r.action === 'pick' ? '取盘' : '放盘'} · 设备 {r.device} / 库位 {r.slot}
                </option>
              ))}
            </select>
            <select
              aria-label="示教点"
              value={step}
              onChange={(e) => {
                setPlaying(false)
                setStep(Number(e.target.value))
              }}
            >
              {route.points.map((p, i) => (
                <option key={i} value={i}>
                  {p}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => {
                if (!playing && step === route.points.length - 1) setStep(0)
                setPlaying((value) => !value)
              }}
            >
              {playing ? '暂停' : '逐点播放'}
            </button>
          </>
        )}
        {!preview && (
          <button type="button" disabled={submitting} onClick={() => void submit()}>
            {submitting ? '正在提交…' : '运行单盘仿真'}
          </button>
        )}
      </div>
      <div className="station05-canvas-stage">
        <MaterialTwinScene
          {...layers}
          aggregates={assembly}
          hiddenMaterialIds={hiddenIds}
          jointValues={joints}
          selectedMaterialIds={selectedMaterialIds}
          onSelectionChange={onSelectionChange}
        />
      </div>
      <div className="station05-canvas-readout">
        <span>
          {preview
            ? teachingError || (pose ? '示教姿态' : '正在读取示教点…')
            : feedError || (livePose ? '仿真观测已连接' : '等待关节观测…')}
        </span>
        {pose && (
          <>
            <b>{pose.point}</b>
            <span>
              {pose.jointsRad
                .map((angle, i) => `J${i + 1} ${((angle * 180) / Math.PI).toFixed(1)}°`)
                .join('　')}
            </span>
          </>
        )}
        {!preview && runMessage && <span role="status">{runMessage}</span>}
      </div>
    </section>
  )
}
