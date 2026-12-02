import { clearSceneHistory, emitter, sceneRegistry, useScene, type NodeEvent } from '@pascal-app/core'
import { SceneEnvironment, Viewer, useViewer } from '@pascal-app/viewer'
import { CameraControls, CameraControlsImpl } from '@react-three/drei'
import type { MaterialAggregate } from '@unilab/material/domain'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Box3, Sphere } from 'three'
import type { URDFRobot } from 'urdf-loader/src/URDFClasses'
import { materialAggregatesToSceneGraph, type MaterialTransferSceneRoute } from './materialAggregateSceneBridge'
import { indexMaterialSceneObjects, materialIdsToSceneObjectIds } from './materialSceneSelection'
import { configureLabModelRuntime } from './modelRuntime'
import { preparePascalLabPlugin } from './plugin'
import { MODEL_READY_EVENT } from './renderers/LabDeviceRenderer'
import { isLabDeviceNode } from './schema'

type JointValues = Readonly<Record<string, Readonly<Record<string, number>>>>
const noIds: readonly string[] = []
const cameraButtons = {
  left: CameraControlsImpl.ACTION.TRUCK,
  right: CameraControlsImpl.ACTION.ROTATE,
  middle: CameraControlsImpl.ACTION.DOLLY,
  wheel: CameraControlsImpl.ACTION.DOLLY,
}

export interface MaterialTwinSceneProps {
  aggregates: readonly MaterialAggregate[]
  jointValues?: JointValues
  hiddenMaterialIds?: readonly string[]
  selectedMaterialIds?: readonly string[]
  onSelectionChange?: (ids: readonly string[]) => void
  showSites?: boolean
  showMaterialLabels?: boolean
  showMaterialTransfers?: boolean
  materialTransferRoutes?: readonly MaterialTransferSceneRoute[]
}

/** Read-only material projection in the same Pascal viewer used by the workbench. */
export function MaterialTwinScene({
  aggregates, jointValues, hiddenMaterialIds = noIds, selectedMaterialIds = noIds,
  onSelectionChange, showSites = false, showMaterialLabels = false,
  showMaterialTransfers = false, materialTransferRoutes,
}: MaterialTwinSceneProps) {
  const root = useRef<HTMLDivElement>(null)
  const [controls, setControls] = useState<CameraControls | null>(null)
  const [prepared, setPrepared] = useState(false)
  const [failure, setFailure] = useState('')
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set())
  const [fitRevision, setFitRevision] = useState(0)
  const dragStart = useRef<{ x: number; y: number } | null>(null)
  const dragged = useRef(false)
  const scene = useMemo(() => {
    const graph = materialAggregatesToSceneGraph(aggregates, {
      showSites, showMaterialLabels, showMaterialTransfers, materialTransferRoutes,
    })
    for (const node of Object.values(graph.nodes)) {
      if (!isLabDeviceNode(node)) continue
      if (hiddenMaterialIds.includes(node.materialNodeId)) node.visible = false
      // HTML labels live outside Three's visibility tree. A logical CAD mount
      // has no geometry to label, and a hidden shell should leave no label.
      if (!node.renderBody || node.visible === false) node.showLabel = false
    }
    return graph
  }, [aggregates, hiddenMaterialIds, showSites, showMaterialLabels, showMaterialTransfers, materialTransferRoutes])
  const index = useMemo(() => indexMaterialSceneObjects(scene), [scene])
  const failures = useViewer(state => state.itemLoadFailures)
  const reportSelection = useRef(onSelectionChange)
  reportSelection.current = onSelectionChange

  useEffect(() => {
    let active = true
    const restoreRuntime = configureLabModelRuntime({ resolveUrl: model => model.path, fetchOptions: undefined })
    void preparePascalLabPlugin().then(
      () => { if (active) setPrepared(true) },
      (cause: unknown) => { if (active) setFailure(String(cause)) },
    )
    const onReady = (event: Event) => {
      const { nodeId } = (event as CustomEvent<{ nodeId: string }>).detail
      setLoaded(current => new Set(current).add(nodeId))
    }
    window.addEventListener(MODEL_READY_EVENT, onReady)
    return () => {
      active = false
      restoreRuntime()
      window.removeEventListener(MODEL_READY_EVENT, onReady)
    }
  }, [])

  useLayoutEffect(() => {
    if (!prepared) return
    const state = useScene.getState()
    state.setScene(scene.nodes as Parameters<typeof state.setScene>[0],
      scene.rootNodeIds as Parameters<typeof state.setScene>[1],
      { installedPlugins: scene.installedPlugins, hasExplicitPluginInstallState: true })
    clearSceneHistory()
  }, [prepared, scene])

  useLayoutEffect(() => {
    if (!prepared) return
    const viewer = useViewer.getState()
    const previous = { mode: viewer.cameraMode, selection: viewer.selection, paused: viewer.renderPaused }
    viewer.setCameraMode('perspective')
    viewer.setRenderPaused(false)
    viewer.setSelection({ buildingId: 'building_unilab' as never, levelId: 'level_unilab' as never, selectedIds: [] })
    return () => {
      viewer.setSelection(previous.selection)
      viewer.setCameraMode(previous.mode)
      viewer.setRenderPaused(previous.paused)
      viewer.setCameraDragging(false)
      useScene.getState().unloadScene()
    }
  }, [prepared])

  useEffect(() => {
    if (!prepared) return
    const ids = materialIdsToSceneObjectIds(index, selectedMaterialIds)
    const current = useViewer.getState().selection.selectedIds
    if (ids.length !== current.length || ids.some((id, i) => current[i] !== id)) {
      useViewer.getState().setSelection({ selectedIds: ids as never[] })
    }
    return useViewer.subscribe((next, previous) => {
      if (next.selection.selectedIds === previous.selection.selectedIds) return
      const materialIds = [...index].filter(([, id]) => next.selection.selectedIds.includes(id as never))
      reportSelection.current?.(materialIds.map(([id]) => id))
    })
  }, [index, prepared, selectedMaterialIds])

  useEffect(() => {
    if (!prepared) return
    function pick(event: NodeEvent) {
      if (dragged.current || event.node.visible === false) return
      event.stopPropagation()
      useViewer.getState().setSelection({ selectedIds: [event.node.id] })
    }
    // The built-in selection hierarchy is designed for building/level/zone
    // navigation. At this surface, clicks select the stable material identity.
    emitter.on('lab-device:click' as never, pick)
    emitter.on('lab-table:click' as never, pick)
    return () => {
      emitter.off('lab-device:click' as never, pick)
      emitter.off('lab-table:click' as never, pick)
    }
  }, [prepared])

  // Apply hardware/simulation samples to the URDF object, independently of the
  // material graph. Reapply the latest pose if the mesh finishes loading later.
  useLayoutEffect(() => {
    if (!jointValues || !root.current) return
    const applied: Record<string, Record<string, number>> = {}
    for (const [materialId, joints] of Object.entries(jointValues)) {
      const sceneId = index.get(materialId)
      const group = sceneId ? sceneRegistry.nodes.get(sceneId) : undefined
      const robot = group?.getObjectByProperty('isURDFRobot', true) as URDFRobot | undefined
      if (!robot) continue
      const values: Record<string, number> = {}
      for (const [name, radians] of Object.entries(joints)) {
        if (!robot.joints[name] || !Number.isFinite(radians)) continue
        robot.setJointValue(name, radians)
        values[name] = robot.joints[name].jointValue[0]!
      }
      robot.updateMatrixWorld(true)
      applied[materialId] = values
    }
    root.current.dataset.appliedJoints = JSON.stringify(applied)
  }, [index, jointValues, loaded])

  const lastFit = useRef<{ controls: CameraControls; loaded: ReadonlySet<string>; revision: number } | null>(null)
  useEffect(() => {
    if (!controls || !loaded.size) return
    const last = lastFit.current
    if (last?.controls === controls && last.loaded === loaded && last.revision === fitRevision) return
    const visibleBounds = new Box3()
    for (const [materialId, id] of index) {
      if (!loaded.has(id) || hiddenMaterialIds.includes(materialId)) continue
      const group = sceneRegistry.nodes.get(id)
      if (group) visibleBounds.expandByObject(group)
    }
    if (visibleBounds.isEmpty()) return
    lastFit.current = { controls, loaded, revision: fitRevision }
    const sphere = visibleBounds.getBoundingSphere(new Sphere())
    sphere.radius *= 1.04
    // fitToBox snaps to an axis-aligned face. A sphere keeps the assembly
    // in frame at an oblique viewing angle and works in portrait viewports.
    void controls.rotateTo(Math.PI / 7, Math.PI / 3.3, false)
    void controls.fitToSphere(sphere, false)
  }, [controls, index, loaded, hiddenMaterialIds, fitRevision])

  const relevantFailures = aggregates.flatMap(({ material }) => {
    const error = failures[index.get(material.id) ?? '']
    return error ? [material.name + '：' + error] : []
  })
  return (
    <div ref={root} data-models-loaded={loaded.size} aria-label="工站三维场景"
      onPointerDownCapture={event => {
        dragged.current = false
        dragStart.current = { x: event.clientX, y: event.clientY }
      }}
      onPointerMoveCapture={event => {
        const start = dragStart.current
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) dragged.current = true
      }}
      onPointerUpCapture={() => { dragStart.current = null }}
      style={{ position: 'relative', height: '100%', minHeight: 0, width: '100%' }}>
      {prepared && (
        <Viewer useBvh={false} renderContext="viewer" selectionManager="custom">
          <SceneEnvironment />
          <CameraControls ref={setControls} mouseButtons={cameraButtons} />
        </Viewer>
      )}
      {!prepared && <div role="status">{failure || '正在初始化三维场景…'}</div>}
      {relevantFailures.length > 0 && <div role="alert" style={{ position: 'absolute', bottom: 0 }}>
        {relevantFailures.join(' · ')}
      </div>}
      {prepared && <button type="button" style={{ position: 'absolute', right: 8, top: 8 }}
        onClick={() => setFitRevision(revision => revision + 1)}>适配场景</button>}
    </div>
  )
}
