import type { MaterialAggregate } from '@unilab/material'
import { mapBackendMaterialGraph } from './materialBackendGraphCodec'
import { isRecord } from './materialCodecPrimitives'
import { workflowEnvelopeBusinessError } from './workflowEnvelope'

const station = '/__station05'
const api = station + '/api/v1'
const jointNames = Array.from({ length: 6 }, (_, index) => 'cr5_joint_' + (index + 1))

export interface Station05Module {
  displayOnly: boolean
  id: string
  sourceId: string
  materialId: string
  format: 'gltf' | 'urdf'
  url: string
}

export interface Station05Scene {
  modules: Station05Module[]
  aggregates: MaterialAggregate[]
  robotMaterialId: string
  enclosureMaterialId: string
  enclosureVisible: boolean
}

export interface Station05Pose {
  point: string
  jointsRad: readonly number[]
}

export interface Station05Route {
  action: 'pick' | 'place'
  device: number
  slot: number
  points: string[]
}

interface ModuleManifest {
  enclosure_visible: boolean
  modules: {
    id: string
    material_uuid: string
    display_only: boolean
    source_node_id: string
    format: 'gltf' | 'urdf'
    path: string
  }[]
}

async function readJson<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options)
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.msg ?? body?.detail ?? ('HTTP ' + response.status + ' · ' + path))
  }
  return response.json()
}

async function readData<T>(path: string, options?: RequestInit): Promise<T> {
  const envelope = await readJson<{ code: number; data: T }>(api + path, options)
  if (envelope.code !== 0) {
    throw workflowEnvelopeBusinessError(envelope) ?? new Error('工站服务返回异常响应')
  }
  return envelope.data
}

export async function loadStation05Modules(signal?: AbortSignal) {
  const manifest = await readJson<ModuleManifest>(station + '/simulation/modules', { signal })
  const modules: Station05Module[] = manifest.modules.map((entry) => {
    if (!entry.path.startsWith('/api/v1/material-models/')) {
      throw new Error('工站模型路径无效：' + entry.path)
    }
    return {
      id: entry.id,
      sourceId: entry.source_node_id,
      displayOnly: entry.display_only,
      materialId: entry.material_uuid,
      format: entry.format,
      url: station + entry.path
    }
  })
  return { modules, enclosureVisible: manifest.enclosure_visible }
}

export async function loadStation05Scene(signal?: AbortSignal): Promise<Station05Scene> {
  const [manifest, graph] = await Promise.all([
    loadStation05Modules(signal),
    readData<Record<string, unknown>>('/materials/graph?inventory_scope=current', { signal })
  ])
  const inventory = mapBackendMaterialGraph(graph)
  const byMaterial = new Map(manifest.modules.map((item) => [item.materialId, item]))
  const aggregates = inventory.map((aggregate) => {
    const { material } = aggregate
    const item = byMaterial.get(material.id)
    const rendering = material.config.rendering
    const config = item ? {
      ...material.config,
      rendering: {
        ...(isRecord(rendering) ? rendering : {}),
        model: { format: item.format, path: item.url }
      }
    } : { ...material.config, logical_mount: true }
    return { ...aggregate, material: { ...material, config } }
  })
  const robot = manifest.modules.find((item) => item.id === 'robot')
  const enclosure = manifest.modules.find((item) => item.id === 'enclosure')
  const ids = new Set(inventory.map((node) => node.material.id))
  if (!robot || !enclosure || manifest.modules.some((item) => !ids.has(item.materialId))) {
    throw new Error('05 站装配模型与物料图不匹配，请重新连接')
  }
  return { ...manifest, aggregates, robotMaterialId: robot.materialId, enclosureMaterialId: enclosure.materialId }
}

interface RouteProgram {
  source_sha256: { 'point.json': string }
  routes: {
    action: 'pick' | 'place'
    device: number
    robot_slot: number
    steps: { point?: string; offset?: number[] }[]
  }[]
}

export async function loadStation05Teaching(signal?: AbortSignal): Promise<{
  poses: Record<string, Station05Pose>
  routes: Station05Route[]
}> {
  const [level, program] = await Promise.all([
    readJson<{ source_point_sha256: string; points: Record<string, { joint_deg: number[] }> }>(
      '/__station05_assets/level_grip_poses.json', { signal }
    ),
    readJson<RouteProgram>(station + '/simulation/robot-routes', { signal })
  ])
  if (!level.source_point_sha256 || level.source_point_sha256 !== program.source_sha256['point.json']) {
    throw new Error('调平姿态与工站当前示教程序版本不匹配')
  }
  const poses: Record<string, Station05Pose> = {}
  for (const [point, pose] of Object.entries(level.points)) {
    if (pose.joint_deg.length !== 6 || !pose.joint_deg.every(Number.isFinite)) {
      throw new Error('示教点缺少完整的六轴姿态：' + point)
    }
    poses[point] = { point, jointsRad: pose.joint_deg.map((angle) => angle * Math.PI / 180) }
  }
  // Non-zero RelPointUser displacements require IK beyond the calibrated endpoints.
  const routes: Station05Route[] = []
  for (const route of program.routes) {
    const points = route.steps.flatMap((step) => step.point ? [step.point] : [])
    if (route.steps.some((step) => step.offset?.some((value) => value !== 0))) continue
    if (points.length && points.every((point) => poses[point])) {
      routes.push({ action: route.action, device: route.device, slot: route.robot_slot, points })
    }
  }
  return { poses, routes }
}

interface ObservationSample {
  material_uuid: string
  property: string
  seq: number
  quality: string
  value: unknown
}

interface ObservationSnapshot {
  nodes: { uuid: string; properties: Record<string, { sample?: ObservationSample }> }[]
}

// Each SSE connection starts with an atomic snapshot. A motion frame consists
// of six radian samples and the taught point from the same source sequence.
export function watchStation05Robot(
  robotMaterialId: string,
  onPose: (pose: Station05Pose) => void,
  onError?: (error: Error) => void
): () => void {
  let stream: EventSource
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let seq: number | undefined
  let unavailable = false
  const frame = new Map<string, unknown>()

  function apply(sample?: ObservationSample) {
    if (!sample || sample.material_uuid !== robotMaterialId) return
    if (sample.property !== 'taught_point' && !jointNames.includes(sample.property)) return
    if (sample.seq !== seq) {
      frame.clear()
      seq = sample.seq
      unavailable = false
    }
    if (sample.quality !== 'good') {
      if (!unavailable) onError?.(new Error('仿真器暂时没有有效的六轴姿态'))
      unavailable = true
      return
    }
    if (sample.property === 'taught_point' ? typeof sample.value !== 'string' : !Number.isFinite(sample.value)) {
      throw new Error('工站姿态采样值无效')
    }
    frame.set(sample.property, sample.value)
    const point = frame.get('taught_point')
    if (frame.size === 7 && !unavailable && typeof point === 'string') {
      const jointsRad = jointNames.map((joint) => frame.get(joint))
      if (jointsRad.every((angle): angle is number => typeof angle === 'number' && Number.isFinite(angle))) {
        onPose({ point, jointsRad })
      }
    }
  }

  function reconnect(message: string) {
    stream.close()
    clearTimeout(retryTimer)
    retryTimer = setTimeout(connect, 1500)
    onError?.(new Error(message))
  }

  function connect() {
    stream = new EventSource(api + '/device-state/observations/events')
    stream.addEventListener('snapshot', (event) => {
      seq = undefined
      frame.clear()
      try {
        const snapshot: ObservationSnapshot = JSON.parse(event.data)
        const robot = snapshot.nodes.find((node) => node.uuid === robotMaterialId)
        if (!robot) {
          reconnect('观测快照中找不到工站机器人，正在重新同步')
          return
        }
        if (![...jointNames, 'taught_point'].every((key) => robot.properties[key]?.sample)) {
          reconnect('观测快照缺少六轴姿态，正在重新同步')
          return
        }
        for (const entry of Object.values(robot.properties)) apply(entry.sample)
      } catch {
        reconnect('无法解析工站观测快照，正在重新同步')
      }
    })
    stream.addEventListener('update', (event) => {
      try {
        const change = JSON.parse(event.data)
        if (change.kind === 'property.sample') {
          const sample = change.data.sample
          if (!isRecord(sample) || typeof sample.property !== 'string' || !Number.isSafeInteger(sample.seq)) {
            reconnect('关节观测数据不完整，正在重新同步')
            return
          }
          apply(change.data.sample)
        } else if (change.kind === 'scene.invalidated' || change.kind === 'descriptor.changed') {
          reconnect('工站观测配置已更新，正在重新同步')
        }
      } catch {
        reconnect('无法解析工站观测事件，正在重新同步')
      }
    })
    stream.addEventListener('stream.reset', () => reconnect('05 站观测已重置，正在重新同步'))
    // A transport interruption triggers EventSource's automatic reconnect and a new snapshot.
    stream.onerror = () => onError?.(new Error('05 站关节观测连接中断，正在重连'))
  }

  connect()
  return () => {
    clearTimeout(retryTimer)
    stream.close()
  }
}

export async function getStation05Status(signal?: AbortSignal) {
  const status = await readJson<{ status: string; workflow_uuid: string; task_uuid?: string }>(
    station + '/simulation/status', { signal }
  )
  return { status: status.status, workflowId: status.workflow_uuid, taskId: status.task_uuid ?? null }
}

export async function runStation05Workflow(workflowId: string, idempotencyKey: string): Promise<string> {
  const options = (body: object): RequestInit => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  })
  const request = { run_mode: 'normal', input: {} }
  const report = await readData<{
    can_run: boolean
    summary?: { confirmation_required_count?: number }
    preparation?: unknown
  }>('/workflows/' + encodeURIComponent(workflowId) + '/run-preflight', options(request))
  if (!report.can_run || (report.summary?.confirmation_required_count ?? 0) > 0 || report.preparation) {
    throw new Error('单盘仿真未通过运行前检查，请在工站工作流中核对准备项')
  }
  const task = await readData<{ uuid: string }>('/workflow-tasks', options({
    ...request, workflow_uuid: workflowId, description: '单盘 4 mL 测试', idempotency_key: idempotencyKey
  }))
  return task.uuid
}
